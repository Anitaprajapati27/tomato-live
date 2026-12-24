import fp from "fastify-plugin";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "../../config.js";
import { redis } from "../../redis.js";

type Rule = { name: string; method: string; url: string; limit: number; by: "ip" | "user" };

const WINDOW_MS = 60_000;
const DEFAULT_USER = 6000;
const DEFAULT_ANON = 600;

// Strict where abuse is likely or calls are costly, generous on the core flow
const RULES: Rule[] = [
  { name: "auth", method: "POST", url: "/api/auth/login", limit: 30, by: "ip" },
  { name: "auth", method: "POST", url: "/api/auth/register", limit: 30, by: "ip" },
  { name: "support", method: "POST", url: "/api/support/ask", limit: 60, by: "user" },
  { name: "ping", method: "POST", url: "/api/riders/:id/location", limit: 300, by: "user" },
  { name: "order-create", method: "POST", url: "/api/orders", limit: 1200, by: "user" },
  { name: "track", method: "GET", url: "/api/orders/:id/track", limit: 120, by: "user" },
  { name: "webhook", method: "POST", url: "/api/payments/webhook", limit: 3000, by: "ip" },
];
const EXEMPT = new Set(["/", "/health", "/api/eval/actors"]);

// INCR and the expiry happen in one atomic step, so a crash can never leave a counter that never resets
const LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {c, ttl}`;
(redis as any).defineCommand("rateHit", { numberOfKeys: 1, lua: LUA });

// The identity comes from a VERIFIED token. A forged or invalid token counts as an anonymous IP,
// so nobody can spend another user's quota by claiming their id.
function identify(app: FastifyInstance, req: FastifyRequest): string {
  let token: string | undefined;
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) token = auth.slice(7);
  else {
    const qi = req.url.indexOf("?");
    if (qi >= 0) token = new URLSearchParams(req.url.slice(qi + 1)).get("access_token") ?? undefined;
  }
  if (token) {
    try {
      const p = app.jwt.verify<{ sub: string }>(token);
      if (p?.sub) return `u:${p.sub}`;
    } catch { /* fall through to IP */ }
  }
  return `ip:${req.ip}`;
}

export default fp(async (app) => {
  if (!config.RATE_LIMIT_ENABLED) return;

  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "OPTIONS") return; // CORS preflight
    const url = req.routeOptions?.url;
    if (url && (EXEMPT.has(url) || url.startsWith("/docs"))) return;

    const id = identify(app, req);
    const rule = url ? RULES.find((r) => r.url === url && r.method === req.method) : undefined;
    const who = rule?.by === "ip" ? `ip:${req.ip}` : id;
    const base = rule?.limit ?? (id.startsWith("u:") ? DEFAULT_USER : DEFAULT_ANON);
    const limit = Math.max(1, Math.round(base * config.RATE_LIMIT_SCALE));

    let count: number, ttlMs: number;
    try {
      [count, ttlMs] = (await (redis as any).rateHit(`rl:${rule?.name ?? "default"}:${who}`, WINDOW_MS)) as [number, number];
    } catch (e) {
      req.log.warn({ err: (e as Error).message }, "rate limiter unavailable, allowing request");
      return; // fail open
    }

    const resetSec = Math.max(1, Math.ceil(ttlMs / 1000));
    reply.header("X-RateLimit-Limit", limit);
    reply.header("X-RateLimit-Remaining", Math.max(0, limit - count));
    reply.header("X-RateLimit-Reset", resetSec);

    if (count > limit) {
      reply.header("Retry-After", resetSec);
      return reply.code(429).send({
        error: {
          code: "RATE_LIMITED",
          message: `Too many requests. Try again in ${resetSec} seconds.`,
          details: { limit, window_seconds: 60, retry_after_seconds: resetSec },
        },
      });
    }
  });
}, { name: "rate-limit" });