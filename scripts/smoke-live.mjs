import { createHmac } from "node:crypto";

const BASE = (process.argv[2] ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const near = { lat: 18.5204, lng: 73.8567 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = () => Math.random().toString(36).slice(2);
let failed = 0;
const check = (name, ok, info) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(info)}`);
  if (!ok) failed++;
};
async function call(method, path, { token, body, headers, raw } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) { payload = raw; h["content-type"] = "application/json"; }
  else if (body !== undefined) { payload = JSON.stringify(body); h["content-type"] = "application/json"; }
  const res = await fetch(BASE + path, { method, headers: h, body: payload, signal: AbortSignal.timeout(60000) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}
const hook = (payload, secret = SECRET) => {
  const raw = JSON.stringify(payload), t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return call("POST", "/api/payments/webhook", { raw, headers: { "x-signature": `t=${t},v1=${v1}` } });
};
async function waitFor(fn, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(300); }
  return null;
}
async function sse(path, token, onSnapshot) {
  const ac = new AbortController();
  const res = await fetch(BASE + path, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  if (res.status !== 200) return { status: res.status, text: "" };
  const reader = res.body.getReader(), dec = new TextDecoder();
  let text = "", fired = false;
  const end = Date.now() + 15000;
  try {
    while (Date.now() < end) {
      const chunk = await Promise.race([
        reader.read().catch(() => ({ done: true })),
        sleep(Math.max(1, end - Date.now())).then(() => ({ done: true })),
      ]);
      if (chunk.done) break;
      text += dec.decode(chunk.value, { stream: true });
      if (!fired && text.includes("event: snapshot")) { fired = true; await onSnapshot(); }
      if (text.includes("event: location")) break;
    }
  } finally { ac.abort(); }
  return { status: 200, text };
}

console.log(`Checking ${BASE} (first request may take ~30s if the server was asleep)`);
let r = await call("GET", "/health");
check("GET /health", r.status === 200 && r.body?.status === "ok", r);
const docs = await fetch(BASE + "/docs/");
check("GET /docs (Swagger UI)", docs.status === 200, docs.status);

const a = (await call("POST", "/api/eval/actors", {
  body: { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 },
})).body;
check("POST /api/eval/actors has the exact shape",
  a?.riders?.[0]?.token && a.riders[0].capacity === 2 && a.restaurants?.[0]?.token && a.customers?.[0]?.token, a);
const [rider] = a.riders, [rest] = a.restaurants, [cust] = a.customers;

r = await call("POST", `/api/riders/${rider.id}/location`, { token: rider.token, body: near });
check("rider location ping", r.status === 200, r);

const key = "live-" + rnd();
const orderBody = { restaurant_id: rest.id, items: [{ name: "Pizza", price: 250, qty: 2 }] };
r = await call("POST", "/api/orders", { token: cust.token, headers: { "Idempotency-Key": key }, body: orderBody });
check("create order -> 201 PLACED, total 500", r.status === 201 && r.body.status === "PLACED" && r.body.total === 500, r);
const order = r.body;
r = await call("POST", "/api/orders", { token: cust.token, headers: { "Idempotency-Key": key }, body: orderBody });
check("same Idempotency-Key -> same order", r.body?.id === order.id, r);

const evt = { id: "evt_" + rnd(), type: "payment.succeeded", data: { order_id: order.id, amount: order.total } };
r = await hook(evt, "whsec_wrong");
check("forged webhook -> 401", r.status === 401, r);
r = await call("POST", `/api/orders/${order.id}/status`, { token: rest.token, body: { status: "ACCEPTED" } });
check("accept before payment -> 409", r.status === 409, r);
r = await hook(evt);
check("valid webhook -> order ACCEPTED", r.status === 200 && r.body.order.status === "ACCEPTED", r);
r = await hook(evt);
check("replayed webhook -> duplicate, no second effect", r.status === 200 && r.body.duplicate === true, r);

r = await call("POST", `/api/orders/${order.id}/status`, { token: rest.token, body: { status: "READY" } });
check("restaurant marks READY", r.status === 200 && r.body.status === "READY", r);

const offer = await waitFor(async () =>
  (await call("GET", `/api/riders/${rider.id}/offers`, { token: rider.token })).body?.offers?.find((o) => o.order_id === order.id));
check("rider receives an offer (async dispatch)", !!offer, "no offer within 20s");
if (!offer) process.exit(1);
r = await call("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
check("rider accepts offer", r.status === 200, r);

const t = await sse(`/api/orders/${order.id}/track`, cust.token, () =>
  call("POST", `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: near.lat + 0.001, lng: near.lng } }));
check("SSE tracking: snapshot arrives", t.status === 200 && t.text.includes("event: snapshot"), t.status);
check("SSE tracking: live location event with ETA", /event: location[\s\S]*"eta_seconds":\d+/.test(t.text), t.text.slice(-300));

r = await call("POST", `/api/orders/${order.id}/status`, { token: rider.token, body: { status: "PICKED_UP" } });
check("rider PICKED_UP", r.status === 200, r);
r = await call("POST", "/api/support/ask", { token: cust.token, body: { question: "where is my order?", order_id: order.id } });
check("support answers from real data", r.status === 200 && r.body.facts?.status === "PICKED_UP" && r.body.answer, r);
console.log(`      support mode: ${r.body?.mode}`);
r = await call("POST", `/api/orders/${order.id}/status`, { token: rider.token, body: { status: "DELIVERED" } });
check("rider DELIVERED", r.status === 200 && r.body.status === "DELIVERED", r);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);