import { enqueueDispatch } from "../dispatch/queue.js";
import { publishOrderEvent } from "../tracking/events.js";

// Called AFTER an order status change has been committed.
export async function onOrderChanged(order: any, from: string): Promise<void> {
  const tasks: Promise<unknown>[] = [
    publishOrderEvent(order.id, { type: "status", from, status: order.status, rider_id: order.rider_id }),
  ];
  if (order.status === "READY") tasks.push(enqueueDispatch(order.id));
  const results = await Promise.allSettled(tasks); // one failure must not block the other
  for (const r of results) if (r.status === "rejected") console.error("onOrderChanged task failed", r.reason);
}