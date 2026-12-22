import { z } from "zod";

const schema = z.object({
  PG_POOL_MAX: z.coerce.number().default(20),
  DISPATCH_RETRY_SECONDS: z.coerce.number().default(3),
  LLM_BASE_URL: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().default(10000),
  SUPPORT_MODE: z.enum(["auto", "rules"]).default("auto"),
  RIDER_AVG_SPEED_KMH: z.coerce.number().default(20),
  DISPATCH_CONCURRENCY: z.coerce.number().default(10),
  REAPER_INTERVAL_MS: z.coerce.number().default(1000),
  SWEEP_INTERVAL_SECONDS: z.coerce.number().default(5),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().default(300),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(16),
  WEBHOOK_SECRET: z.string().default("whsec_aiopen_r2_test"),
  ENABLE_EVAL: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  OFFER_TTL_SECONDS: z.coerce.number().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().default(60),
  DISPATCH_RADIUS_KM: z.coerce.number().default(5),
});
export const config = schema.parse(process.env);