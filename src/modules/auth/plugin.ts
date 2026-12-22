import fp from "fastify-plugin";
import jwt from "@fastify/jwt";
import type { FastifyRequest } from "fastify";
import { config } from "../../config.js";
import { Errors } from "../../errors.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; role: Role };
    user: { sub: string; role: Role };
  }
}
declare module "fastify" {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest) => Promise<void>;
    requireRole: (...roles: Role[]) => (req: FastifyRequest) => Promise<void>;
  }
}

export default fp(async (app) => {
  await app.register(jwt, { secret: config.JWT_SECRET, sign: { expiresIn: "7d" } });

  app.decorate("authenticate", async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw Errors.unauthorized("Invalid or missing token");
    }
  });

  app.decorate("requireRole", (...roles: Role[]) => async (req: FastifyRequest) => {
    await app.authenticate(req);
    if (!roles.includes(req.user.role)) {
      throw Errors.forbidden(`Requires role: ${roles.join(" or ")}`);
    }
  });
});