import { redis } from "../../redis.js";

export const orderChannel = (id: string) => `ch:order:${id}`;
export const riderChannel = (id: string) => `ch:rider:${id}`;

export async function publishOrderEvent(orderId: string, ev: Record<string, unknown>) {
  await redis.publish(orderChannel(orderId), JSON.stringify({ ...ev, ts: Date.now() }));
}