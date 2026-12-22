import { query } from "../../db/pool.js";
import { buildFacts, getTimeline, loadOrderForCaller, type Caller, type Facts } from "./facts.js";

export type ToolCtx = { caller: Caller; seen: Map<string, Facts>; used: string[] };

const orderIdParam = {
  type: "object",
  properties: { order_id: { type: "string", description: "The order UUID" } },
  required: ["order_id"],
  additionalProperties: false,
};

export const TOOL_DEFS = [
  { type: "function", function: {
    name: "list_my_orders",
    description: "List the customer's most recent orders (id, status, created_at). Use only if you have no order id.",
    parameters: { type: "object", properties: {}, additionalProperties: false } } },
  { type: "function", function: {
    name: "get_order_status",
    description: "Current real status of an order: status, payment, whether a rider is assigned, rider location age, ETA in seconds (null if unknown), minutes in current status.",
    parameters: orderIdParam } },
  { type: "function", function: {
    name: "get_order_timeline",
    description: "Chronological events of an order (placed, payment, status changes, rider offers/assignment).",
    parameters: orderIdParam } },
  { type: "function", function: {
    name: "get_delay_analysis",
    description: "Whether the order is delayed and the classified reason code with detail. Use for 'why is it late'.",
    parameters: orderIdParam } },
];

async function factsFor(ctx: ToolCtx, orderId: string): Promise<Facts> {
  const o = await loadOrderForCaller(ctx.caller, orderId); // ownership is enforced here, not by the model
  const f = await buildFacts(o);
  ctx.seen.set(o.id, f);
  return f;
}

export async function runTool(ctx: ToolCtx, name: string, args: any): Promise<unknown> {
  ctx.used.push(name);
  try {
    switch (name) {
      case "list_my_orders": {
        if (ctx.caller.role !== "customer") return { error: "Only customers can list their orders; an order_id is required." };
        const { rows } = await query(
          "SELECT id, status, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 5",
          [ctx.caller.id]
        );
        return { orders: rows };
      }
      case "get_order_status": {
        const { delay: _d, ...rest } = await factsFor(ctx, String(args?.order_id ?? ""));
        return rest;
      }
      case "get_delay_analysis": {
        const id = String(args?.order_id ?? "");
        const f = ctx.seen.get(id) ?? (await factsFor(ctx, id));
        return { order_id: f.order_id, status: f.status, ...f.delay, minutes_in_status: Math.round(f.minutes_in_status) };
      }
      case "get_order_timeline": {
        const o = await loadOrderForCaller(ctx.caller, String(args?.order_id ?? ""));
        const ev = await getTimeline(o.id);
        return {
          order_id: o.id,
          events: ev.map((e) => ({
            type: e.type,
            at: new Date(e.created_at).toISOString(),
            ...(e.type === "STATUS_CHANGED" ? { to: e.data?.to } : {}), // no rider ids or payment ids leak
          })),
        };
      }
      default:
        return { error: `Unknown tool ${name}` };
    }
  } catch (e: any) {
    return { error: e?.message ?? "tool failed" };
  }
}