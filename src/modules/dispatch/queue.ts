import { Queue } from "bullmq";
import { config } from "../../config.js";

// BullMQ gets plain connection options (not our ioredis instance) to avoid version clashes
const u = new URL(config.REDIS_URL);
export const bullConnection = {
  host: u.hostname,
  port: Number(u.port || 6379),
  username: u.username ? decodeURIComponent(u.username) : undefined,
  password: u.password ? decodeURIComponent(u.password) : undefined,
  tls: u.protocol === "rediss:" ? {} : undefined,
  maxRetriesPerRequest: null as null,
};

export const dispatchQueue = new Queue("dispatch", {
  connection: bullConnection,
  defaultJobOptions: {
    removeOnComplete: true,  // frees the jobId so the order can be queued again later
    removeOnFail: true,
    attempts: 3,
    backoff: { type: "exponential", delay: 500 },
  },
});

// jobId dedupes: while a job for this order is waiting, adding another is a no-op
export function enqueueDispatch(orderId: string) {
  return dispatchQueue.add("dispatch", { orderId }, { jobId: `dispatch-${orderId}` });
}