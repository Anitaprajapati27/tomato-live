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
const hav = (a, b) => {
  const R = 6371, rad = Math.PI / 180;
  const dLa = (b.lat - a.lat) * rad, dLo = (b.lng - a.lng) * rad;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}

// Minimal SSE client built on fetch streaming
async function openStream(path, { token, queryToken } = {}) {
  const ac = new AbortController();
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const url = BASE + path + (queryToken ? `?access_token=${queryToken}` : "");
  const res = await fetch(url, { headers, signal: ac.signal });
  const out = { status: res.status, contentType: res.headers.get("content-type"), events: [], ended: false, close: () => ac.abort() };
  if (res.status !== 200) { out.body = await res.json().catch(() => null); return out; }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "";
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          let name = "message", data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) name = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (data) out.events.push({ name, data: JSON.parse(data), at: Date.now() });
        }
      }
    } catch {}
    out.ended = true;
  })();
  return out;
}
const waitNew = (s, pred, from = 0, ms = 6000) =>
  waitFor(() => s.events.slice(from).find(pred), ms);

// ---- setup ----
const center = { lat: 10 + Math.random() * 30, lng: 60 + Math.random() * 60 };
const a = (await call("POST", "/api/eval/actors", {
  body: { riders: 1, restaurants: 1, customers: 2, near: center, rider_capacity: 2 },
})).body;
const rider = a.riders[0], rest = a.restaurants[0], [cust, other] = a.customers;
const rl = (await db.query("SELECT lat, lng FROM users WHERE id = $1", [rest.id])).rows[0];
const cl = (await db.query("SELECT lat, lng FROM users WHERE id = $1", [cust.id])).rows[0];

const ping = (lat, lng) => call("POST", `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat, lng } });
const setStatus = (id, token, status) => call("POST", `/api/orders/${id}/status`, { token, body: { status } });
const newOrder = async () => (await call("POST", "/api/orders", {
  token: cust.token, headers: { "Idempotency-Key": "t-" + rnd() },
  body: { restaurant_id: rest.id, items: [{ name: "Pizza", price: 100, qty: 1 }] },
})).body;

await ping(rl.lat + dLat(2), rl.lng);
const o = await newOrder();
const path = `/api/orders/${o.id}/track`;

// ---- access control ----
let s = await openStream(path);
check("no token -> 401", s.status === 401 && s.body?.error?.code === "UNAUTHORIZED", { status: s.status, body: s.body });
s = await openStream(path, { token: other.token });
check("another customer -> 403", s.status === 403, { status: s.status });
s = await openStream(path, { token: rider.token });
check("rider not assigned to the order -> 403", s.status === 403, { status: s.status });
s = await openStream("/api/orders/not-a-uuid/track", { token: cust.token });
check("bad order id -> 404", s.status === 404, { status: s.status });
s = await openStream(`/api/orders/00000000-0000-4000-8000-000000000000/track`, { token: cust.token });
check("unknown order -> 404", s.status === 404, { status: s.status });

// ---- two live subscribers ----
const s1 = await openStream(path, { token: cust.token });
const s2 = await openStream(path, { queryToken: cust.token });
check("stream opens with Content-Type text/event-stream", s1.status === 200 && /text\/event-stream/.test(s1.contentType ?? ""), { status: s1.status, ct: s1.contentType });
check("?access_token= works for browser EventSource", s2.status === 200, { status: s2.status });

const snap = await waitNew(s1, (e) => e.name === "snapshot");
check("first event is a snapshot: PLACED, no rider, ETA null",
  snap && s1.events[0].name === "snapshot" && snap.data.status === "PLACED" &&
  snap.data.rider_location === null && snap.data.eta_seconds === null, snap?.data);

// ---- status events (both subscribers) ----
await db.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [o.id]);
await setStatus(o.id, rest.token, "ACCEPTED");
const acc1 = await waitNew(s1, (e) => e.name === "status" && e.data.status === "ACCEPTED");
const acc2 = await waitNew(s2, (e) => e.name === "status" && e.data.status === "ACCEPTED");
check("both subscribers receive ACCEPTED", !!acc1 && !!acc2, { s1: !!acc1, s2: !!acc2 });

await setStatus(o.id, rest.token, "READY");
check("READY status event received", !!(await waitNew(s1, (e) => e.name === "status" && e.data.status === "READY")));

// ---- dispatch -> assigned event ----
const offer = must(await waitFor(async () =>
  (await call("GET", `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers.find((x) => x.order_id === o.id), 10000),
  "no offer arrived");
const acceptRes = await call("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
check("rider accepts the offer", acceptRes.status === 200, acceptRes);

const asg = await waitNew(s1, (e) => e.name === "assigned");
check("customer gets an 'assigned' event with the rider id", asg?.data.rider_id === rider.id, asg?.data);

const total = hav({ lat: rl.lat + dLat(2), lng: rl.lng }, rl) + hav(rl, cl);
const eta0 = asg?.data.eta_seconds;
check(`ETA right after assignment is sensible (${eta0}s for ${total.toFixed(2)} km)`,
  typeof eta0 === "number" && eta0 >= total * 60 && eta0 <= total * 720, { eta0, total });

s = await openStream(path, { token: rider.token });
check("assigned rider can now track the order", s.status === 200, { status: s.status });
s.close();

// ---- live location + ETA ----
const etas = [], latencies = [];
let lastLocEvent = null;
for (const km of [1, 0.4, 0.1]) {
  const n = s1.events.length, t0 = Date.now();
  await ping(rl.lat + dLat(km), rl.lng);
  const ev = await waitNew(s1, (e) => e.name === "location", n, 5000);
  etas.push(ev?.data.eta_seconds);
  latencies.push(ev ? ev.at - t0 : Infinity);
  lastLocEvent = ev ?? lastLocEvent;
}
check("a location event arrives after every ping", etas.every((x) => typeof x === "number"), etas);
check("ETA decreases as the rider approaches", etas[0] > etas[1] && etas[1] > etas[2], etas);
check("location event latency under 1.5s", Math.max(...latencies) < 1500, latencies);
check("location event carries the rider's position",
  Math.abs(lastLocEvent?.data.rider_location?.lat - (rl.lat + dLat(0.1))) < 1e-6, lastLocEvent?.data);
const loc2 = s2.events.filter((e) => e.name === "location").length;
check("second subscriber also receives the location events", loc2 >= 3, loc2);

// ---- pickup: ETA now targets the customer ----
setStatus(o.id, rider.token, "PICKED_UP");
const pk = await waitNew(s1, (e) => e.name === "status" && e.data.status === "PICKED_UP");
check("PICKED_UP status event carries a numeric ETA", typeof pk?.data.eta_seconds === "number", pk?.data);
{
  const n = s1.events.length;
  await ping(rl.lat, rl.lng);
  const ev = await waitNew(s1, (e) => e.name === "location", n, 5000);
  check(`after pickup the ETA targets the customer and drops (${ev?.data.eta_seconds}s < ${etas[2]}s)`,
    typeof ev?.data.eta_seconds === "number" && ev.data.eta_seconds < etas[2], ev?.data);
}

// ---- delivery ends the stream ----
await ping(cl.lat, cl.lng);
await sleep(200);
await setStatus(o.id, rider.token, "DELIVERED");
const del = await waitNew(s1, (e) => e.name === "status" && e.data.status === "DELIVERED");
check("DELIVERED event has ETA 0", del?.data.eta_seconds === 0, del?.data);
check("stream closes after DELIVERED (both subscribers)", !!(await waitFor(() => s1.ended && s2.ended, 4000)), { s1: s1.ended, s2: s2.ended });

const seq = (st) => st.events.filter((e) => e.name === "status").map((e) => e.data.status).join(",");
check("both subscribers saw the same status sequence", seq(s1) === seq(s2) && seq(s1) === "ACCEPTED,READY,PICKED_UP,DELIVERED", { s1: seq(s1), s2: seq(s2) });

// ---- reconnect after the fact: snapshot only, then close ----
const s3 = await openStream(path, { token: cust.token });
const snap3 = await waitNew(s3, (e) => e.name === "snapshot");
check("reconnect after delivery -> DELIVERED snapshot with last rider location",
  snap3?.data.status === "DELIVERED" && snap3.data.rider_location !== null, snap3?.data);
check("...and the stream closes by itself", !!(await waitFor(() => s3.ended, 3000)));

// ---- cancellation ----
const o2 = await newOrder();
const s4 = await openStream(`/api/orders/${o2.id}/track`, { token: cust.token });
await waitNew(s4, (e) => e.name === "snapshot");
await setStatus(o2.id, cust.token, "CANCELLED");
const can = await waitNew(s4, (e) => e.name === "status" && e.data.status === "CANCELLED");
check("CANCELLED event has no ETA", can && can.data.eta_seconds === null, can?.data);
check("stream closes after CANCELLED", !!(await waitFor(() => s4.ended, 3000)));

[s1, s2, s3, s4].forEach((x) => x.close());
console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
await db.end();
process.exit(failed ? 1 : 0);