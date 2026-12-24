import { createHmac, randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
const BASE = (args.base ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const N_RIDERS = Number(args.riders ?? 100);
const N_ORDERS = Number(args.orders ?? 300);
const MINUTES = Number(args.minutes ?? 2);
const DRAIN = Number(args.drain ?? 60);
const SPEED_KMH = Number(args["speed-kmh"] ?? 240); // sped-up so a short run completes deliveries
const IGNORE_P = Number(args.ignore ?? 0.1);
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const CENTER = { lat: Number(args.lat ?? 18.5204), lng: Number(args.lng ?? 73.8567) };
const RUN = randomUUID().slice(0, 8);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const pct = (arr, p) => arr.length ? arr.slice().sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))] : null;
const hav = (a, b) => {
  const R = 6371, rad = Math.PI / 180;
  const dLa = (b.lat - a.lat) * rad, dLo = (b.lng - a.lng) * rad;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};

let stopped = false, netErrors = 0, serverErrors = 0;
const latencies = [], violations = [], problems = [];
const stats = { created: 0, createFail: 0, paid: 0, payFail: 0, ready: 0, accepted: 0, delivered: 0, ignored: 0, dupChecks: 0, replayChecks: 0 };
const acceptCodes = {};
const acceptedBy = new Map();
const recById = new Map();

async function api(method, path, { token, body, headers, raw } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) { payload = raw; h["content-type"] = "application/json"; }
  else if (body !== undefined) { payload = JSON.stringify(body); h["content-type"] = "application/json"; }
  const t0 = performance.now();
  try {
    const res = await fetch(BASE + path, { method, headers: h, body: payload, signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    latencies.push(performance.now() - t0);
    if (res.status >= 500) serverErrors++;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json };
  } catch { netErrors++; return { status: 0, body: null }; }
}

function signedWebhook(payload) {
  const raw = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
  return api("POST", "/api/payments/webhook", { raw, headers: { "x-signature": `t=${t},v1=${v1}` } });
}

// ---------- setup ----------
console.log(`Target ${BASE} | ${N_RIDERS} riders, ${N_ORDERS} orders over ${MINUTES} min, drain ${DRAIN}s`);
const setup = await api("POST", "/api/eval/actors", {
  body: { riders: N_RIDERS, restaurants: 20, customers: 60, near: CENTER, rider_capacity: 2 },
});
if (setup.status !== 200) { console.log("Could not create actors (is ENABLE_EVAL=true?)", setup); process.exit(1); }
const { riders: rs, restaurants, customers } = setup.body;
const riders = rs.map((r) => ({
  id: r.id, token: r.token, cap: r.capacity ?? 2,
  pos: { lat: CENTER.lat + rand(-0.01, 0.01), lng: CENTER.lng + rand(-0.01, 0.01) },
  queue: [], seen: new Set(), holding: 0,
}));

// ---------- rider behaviour ----------
async function travel(r, to) {
  const km = hav(r.pos, to);
  const secs = Math.max(1.5, (km / SPEED_KMH) * 3600);
  const steps = Math.max(1, Math.round(secs / 0.5));
  const from = { ...r.pos };
  for (let i = 1; i <= steps && !stopped; i++) {
    r.pos = { lat: from.lat + ((to.lat - from.lat) * i) / steps, lng: from.lng + ((to.lng - from.lng) * i) / steps };
    await sleep(500);
  }
}

async function pingLoop(r) {
  await sleep(Math.random() * 5000);
  while (!stopped) {
    await api("POST", `/api/riders/${r.id}/location`, { token: r.token, body: { lat: r.pos.lat, lng: r.pos.lng } });
    await sleep(5000 + (Math.random() - 0.5) * 1000);
  }
}

async function handleOffer(r, o) {
  await sleep(rand(300, 2000));
  if (stopped) return;
  const res = await api("POST", `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });
  const key = res.status === 200 ? "200" : `${res.status}:${res.body?.error?.code ?? "?"}`;
  acceptCodes[key] = (acceptCodes[key] ?? 0) + 1;
  if (res.status !== 200) return;

  const set = acceptedBy.get(o.order_id) ?? new Set();
  set.add(r.id); acceptedBy.set(o.order_id, set);
  if (set.size > 1) violations.push(`DOUBLE ASSIGNMENT: order ${o.order_id} accepted by ${[...set].join(", ")}`);
  r.holding++;
  if (r.holding > r.cap) violations.push(`CAPACITY: rider ${r.id} holds ${r.holding} > ${r.cap}`);
  stats.accepted++;
  const rec = recById.get(o.order_id);
  if (rec) rec.acceptedAt = Date.now();
  r.queue.push({ orderId: o.order_id, pickup: res.body.order.pickup, drop: res.body.order.drop });
}

async function offerLoop(r) {
  await sleep(Math.random() * 1000);
  while (!stopped) {
    const res = await api("GET", `/api/riders/${r.id}/offers`, { token: r.token });
    for (const o of res.body?.offers ?? []) {
      if (r.seen.has(o.offer_id)) continue;
      r.seen.add(o.offer_id);
      if (Math.random() < IGNORE_P) { stats.ignored++; continue; }
      handleOffer(r, o);
    }
    await sleep(1000);
  }
}

async function workLoop(r) {
  while (!stopped) {
    const job = r.queue.shift();
    if (!job) { await sleep(250); continue; }
    await travel(r, job.pickup);
    const pk = await api("POST", `/api/orders/${job.orderId}/status`, { token: r.token, body: { status: "PICKED_UP" } });
    if (pk.status !== 200) { problems.push(`PICKED_UP failed ${pk.status} ${JSON.stringify(pk.body?.error)}`); r.holding--; continue; }
    await travel(r, job.drop);
    r.holding--; // freed on the client first, so a late client-side decrement can never cause a false alarm
    const dl = await api("POST", `/api/orders/${job.orderId}/status`, { token: r.token, body: { status: "DELIVERED" } });
    if (dl.status === 200) { stats.delivered++; const rec = recById.get(job.orderId); if (rec) rec.deliveredAt = Date.now(); }
    else { r.holding++; problems.push(`DELIVERED failed ${dl.status} ${JSON.stringify(dl.body?.error)}`); }
  }
}

// ---------- order pipeline ----------
async function orderFlow(i, startAt) {
  await sleep(Math.max(0, startAt - Date.now()));
  if (stopped) return;
  const cust = pick(customers), rest = pick(restaurants);
  const items = [{ name: "Meal", price: 100 + Math.floor(rand(0, 400)), qty: 1 + Math.floor(rand(0, 3)) }];
  const total = items.reduce((s, x) => s + x.price * x.qty, 0);
  const key = `sim-${RUN}-${i}`;
  const create = () => api("POST", "/api/orders", {
    token: cust.token, headers: { "Idempotency-Key": key }, body: { restaurant_id: rest.id, items },
  });

  let res;
  if (Math.random() < 0.05) {
    stats.dupChecks++;
    const [a, b] = await Promise.all([create(), create()]);
    res = a.status === 201 ? a : b;
    if (!(a.body?.id && a.body.id === b.body?.id)) violations.push(`IDEMPOTENCY: same key gave different orders (${a.body?.id} vs ${b.body?.id})`);
  } else res = await create();
  if (res.status !== 201 && res.status !== 200) { stats.createFail++; problems.push(`create failed ${res.status} ${JSON.stringify(res.body?.error)}`); return; }

  const rec = { id: res.body.id, token: cust.token, restToken: rest.token, createdAt: Date.now() };
  recById.set(rec.id, rec); stats.created++;

  const event = { id: `evt_${RUN}_${i}`, type: "payment.succeeded", data: { order_id: rec.id, amount: total } };
  const pay = await signedWebhook(event);
  if (pay.status !== 200) { stats.payFail++; problems.push(`webhook failed ${pay.status} ${JSON.stringify(pay.body?.error)}`); return; }
  stats.paid++;
  if (Math.random() < 0.03) {
    stats.replayChecks++;
    const again = await signedWebhook(event);
    if (!(again.status === 200 && again.body?.duplicate === true)) violations.push(`WEBHOOK REPLAY not idempotent for ${rec.id}: ${again.status}`);
  }

  await sleep(rand(3000, 12000)); // restaurant prep time
  if (stopped) return;
  rec.readyAt = Date.now();
  const rd = await api("POST", `/api/orders/${rec.id}/status`, { token: rest.token, body: { status: "READY" } });
  if (rd.status !== 200) { problems.push(`READY failed ${rd.status} ${JSON.stringify(rd.body?.error)}`); return; }
  stats.ready++;
}

// ---------- run ----------
const t0 = Date.now();
riders.forEach((r) => { pingLoop(r); offerLoop(r); workLoop(r); });
const starts = Array.from({ length: N_ORDERS }, () => t0 + 2000 + Math.random() * MINUTES * 60_000).sort((a, b) => a - b);
const flows = starts.map((s, i) => orderFlow(i, s));

const total = MINUTES * 60 + DRAIN + 5;
const progress = setInterval(() => {
  console.log(`t=${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s  created=${stats.created} paid=${stats.paid} ready=${stats.ready} accepted=${stats.accepted} delivered=${stats.delivered}  violations=${violations.length} 5xx=${serverErrors}`);
}, 10_000);
await sleep(total * 1000);
stopped = true; clearInterval(progress);
await Promise.race([Promise.allSettled(flows), sleep(3000)]);

// ---------- final cross-check against the server ----------
const recs = [...recById.values()];
const final = { DELIVERED: 0, PICKED_UP: 0, READY_assigned: 0, READY_waiting: 0, other: 0 };
const leftovers = [];
for (let i = 0; i < recs.length; i += 25) {
  await Promise.all(recs.slice(i, i + 25).map(async (rec) => {
    const r = await api("GET", `/api/orders/${rec.id}`, { token: rec.token });
    if (r.status !== 200) { problems.push(`final GET ${rec.id} -> ${r.status}`); return; }
    const o = r.body, by = acceptedBy.get(rec.id);
    if (["PLACED", "ACCEPTED", "READY"].includes(o.status)) leftovers.push(rec);
    if (o.rider_id && !(by && by.has(o.rider_id))) violations.push(`MISMATCH: order ${rec.id} has rider ${o.rider_id} but accepts were ${by ? [...by] : "none"}`);
    if (!o.rider_id && by) violations.push(`MISMATCH: order ${rec.id} accepted by ${[...by]} but server shows no rider`);
    if (o.status === "DELIVERED") final.DELIVERED++;
    else if (o.status === "PICKED_UP") final.PICKED_UP++;
    else if (o.status === "READY") (o.rider_id ? final.READY_assigned++ : final.READY_waiting++);
    else final.other++;
  }));
}
await Promise.all(leftovers.map((rec) =>
  api("POST", `/api/orders/${rec.id}/status`, { token: rec.restToken, body: { status: "CANCELLED" } })));

const waits = recs.filter((r) => r.acceptedAt && r.readyAt).map((r) => (r.acceptedAt - r.readyAt) / 1000);
const f = (x) => (x === null ? "n/a" : x.toFixed(1) + "s");
console.log("\n================ REPORT ================");
console.log(`orders created ${stats.created}/${N_ORDERS} (failed ${stats.createFail}), paid ${stats.paid}, marked READY ${stats.ready}`);
console.log(`final state: delivered ${final.DELIVERED}, picked up ${final.PICKED_UP}, assigned ${final.READY_assigned}, still waiting for a rider ${final.READY_waiting}, other ${final.other}`);
console.log(`accept results: ${JSON.stringify(acceptCodes)}   (offers ignored on purpose: ${stats.ignored})`);
console.log(`READY -> accepted latency: p50 ${f(pct(waits, 50))}, p95 ${f(pct(waits, 95))}, max ${f(waits.length ? Math.max(...waits) : null)}`);
console.log(`HTTP: ${latencies.length} requests, p50 ${pct(latencies, 50)?.toFixed(0)}ms, p95 ${pct(latencies, 95)?.toFixed(0)}ms, 5xx ${serverErrors}, network errors ${netErrors}`);
console.log(`idempotency checks ${stats.dupChecks}, webhook replay checks ${stats.replayChecks}`);
if (problems.length) console.log(`\n${problems.length} problem(s), first 5:\n  ` + problems.slice(0, 5).join("\n  "));
if (violations.length) console.log(`\nVIOLATIONS (${violations.length}):\n  ` + violations.slice(0, 10).join("\n  "));
const ok = violations.length === 0 && serverErrors === 0;
console.log(`\ndouble assignments / capacity breaches / mismatches: ${violations.length}`);
console.log(ok ? "VERDICT: PASS" : "VERDICT: FAIL");
process.exit(ok ? 0 : 1);