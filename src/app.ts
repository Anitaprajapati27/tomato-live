import Fastify from "fastify";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { AppError } from "./errors.js";
import { config } from "./config.js";
import authPlugin from "./modules/auth/plugin.js";
import { authRoutes } from "./modules/auth/routes.js";
import { evalRoutes } from "./modules/eval/routes.js";
import { orderRoutes } from "./modules/orders/routes.js";
import { paymentRoutes } from "./modules/payments/routes.js";
import { riderLocationRoutes } from "./modules/riders/routes.js";
import { dispatchRoutes } from "./modules/dispatch/routes.js";
import { trackingRoutes } from "./modules/tracking/routes.js";
import { supportRoutes } from "./modules/support/routes.js";
import rateLimitPlugin from "./modules/ratelimit/plugin.js";

export async function buildApp() {
     const app = Fastify({
    ignoreTrailingSlash: true,
    trustProxy: true,
    logger: process.env.NODE_ENV === "production" ? { level: "warn" } : true,
  });

  // Error handlers FIRST, so every route registered below inherits them
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message, details: err.details ?? null },
      });
    }
    if (err.validation) {
      return reply.status(400).send({
        error: { code: "VALIDATION_ERROR", message: err.message, details: err.validation },
      });
    }
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    return reply.status(status).send({
      error: {
        code: status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST",
        message: status >= 500 ? "Something went wrong" : err.message,
        details: null,
      },
    });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ error: { code: "NOT_FOUND", message: "Route not found", details: null } })
  );

  await app.register(cors, { origin: true });
  await app.register(swagger, {
    openapi: {
      info: { title: "Tomato Live API", version: "1.0.0" },
      components: {
        securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  await app.register(authPlugin);
  await app.register(rateLimitPlugin);   
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderLocationRoutes);
  await app.register(dispatchRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  if (config.ENABLE_EVAL) await app.register(evalRoutes);

    app.get("/", { schema: { hide: true } }, async (_req, reply) => {
    reply.type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tomato Live API</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;line-height:1.6;color:#1a1a1a}
  h1{margin-bottom:4px} .sub{color:#555;margin-top:0}
  a.btn{display:inline-block;background:#e23744;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;margin:6px 8px 6px 0}
  code{background:#f2f2f2;padding:2px 6px;border-radius:4px} li{margin:6px 0}
  @media (prefers-color-scheme:dark){body{background:#111;color:#eee}.sub{color:#aaa}code{background:#222}}
</style></head><body>
<h1>Tomato Live</h1>
<p class="sub">Order dispatch and live tracking backend</p>
<p><a class="btn" href="/docs">Open API docs (Swagger)</a><a class="btn" href="/health">Health</a></p>
<h3>Try it in 2 minutes</h3>
<ol>
  <li>Open <b>/docs</b>, run <code>POST /api/eval/actors</code> with <code>{"riders":1,"restaurants":1,"customers":1,"near":{"lat":18.52,"lng":73.85}}</code>. It returns ids and tokens.</li>
  <li>Click <b>Authorize</b> and paste the customer token. Then <code>POST /api/orders</code> with an <code>Idempotency-Key</code> header.</li>
  <li>Send the signed payment webhook, mark the order READY as the restaurant, accept the offer as the rider, and watch <code>GET /api/orders/:id/track</code> (SSE).</li>
</ol>
<p>Full flow, architecture and test logins are in the repository README.</p>
</body></html>`);
  });
    app.get("/health", { schema: { hide: true } }, async () => ({ status: "ok" }));
  return app;
  
}