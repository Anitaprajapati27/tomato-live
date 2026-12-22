import { Worker } from "bullmq";
import { config } from "../../config.js";
import { bullConnection } from "./queue.js";
import { dispatchOrder } from "./dispatcher.js";

export function startDispatchWorker(log: { error: (...a: any[]) => void }) {
  const worker = new Worker(
    "dispatch",
    async (job) => { await dispatchOrder(job.data.orderId as string); },
    { connection: bullConnection, concurrency: config.DISPATCH_CONCURRENCY }
  );
  worker.on("failed", (job, err) => log.error({ err, jobId: job?.id }, "dispatch job failed"));
  return worker;
}