const BASE = (process.argv[2] ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const near = { lat: 18.52, lng: 73.85 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, info) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(info)}`);
  if (!ok) failed++;
};
async function call(method, path, { token, body } = {}) {
  const h = {};
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, headers: res.headers };
}
const login = () => call("POST", "/api/auth/login", { body: { email: "nobody@example.com", password: "wrong-password" } });

// 1. exempt route
const hs = [];
for (let i = 0; i < 100; i += 10) hs.push(...(await Promise.all(Array.from({ length: 10 }, () => call("GET", "/health")))));
check("/health is never limited (100 rapid calls)", hs.every((r) => r.status === 200), hs.map((r) => r.status));

// 2. brute-force protection on login (per IP)
const codes = []; let first429 = null, prevRemaining = null, decreasing = true;
for (let i = 0; i < 45 && !first429; i++) {
  const r = await login();
  codes.push(r.status);
  if (r.status === 429) first429 = r;
  else {
    const rem = Number(r.headers.get("x-ratelimit-remaining"));
    if (prevRemaining !== null && !(rem < prevRemaining)) decreasing = false;
    prevRemaining = rem;
  }
}
check("wrong-password logins: 401s, then 429 within 45 tries", !!first429 && codes.slice(0, -1).every((c) => c === 401), codes);
check("429 uses the standard error format", first429?.body?.error?.code === "RATE_LIMITED" && !!first429.body.error.details?.retry_after_seconds, first429?.body);
const ra = Number(first429?.headers.get("retry-after"));
check("429 has Retry-After (1-60 s) and X-RateLimit-Limit", ra >= 1 && ra <= 60 && !!first429?.headers.get("x-ratelimit-limit"), { ra });
check("X-RateLimit-Remaining counts down", decreasing, codes);

// 3. per-user isolation
const a = (await call("POST", "/api/eval/actors", { body: { riders: 0, restaurants: 0, customers: 2, near } })).body;
const [A, B] = a.customers;
const ask = (token) => call("POST", "/api/support/ask", { token, body: { question: "where is my order?", order_id: "00000000-0000-4000-8000-000000000000" } });
const aCodes = [];
for (let i = 0; i < 70 && !aCodes.includes(429); i++) aCodes.push((await ask(A.token)).status);
check("customer A is limited on /api/support/ask (404s then 429)", aCodes.at(-1) === 429, aCodes);
const rb = await ask(B.token);
check("customer B is NOT affected by A's limit", rb.status === 404, rb.status);

// 4. forged token cannot spend A's quota
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const forged = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: A.id, role: "customer" })}.invalidsignature`;
const rf = await ask(forged);
check("forged token claiming A's id -> 401 (own IP bucket, not A's)", rf.status === 401, rf.status);

// 5. the window resets
console.log(`      waiting ${ra + 1}s for the login window to reset...`);
await sleep((ra + 1) * 1000);
const after = await login();
check("after the window resets, login is allowed again (401, not 429)", after.status === 401, after.status);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);