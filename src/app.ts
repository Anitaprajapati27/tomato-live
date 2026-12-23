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

export async function buildApp() {
    const app = Fastify({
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
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderLocationRoutes);
  await app.register(dispatchRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  if (config.ENABLE_EVAL) await app.register(evalRoutes);

  app.get("/health", async () => ({ status: "ok" }));
    app.get("/", { schema: { hide: true } }, async () => ({
    name: "Tomato Live API",
    description: "Order dispatch and live tracking backend",
    docs: "/docs",
    health: "/health",
    openapi: "/docs/json",
  }));
  return app;
}