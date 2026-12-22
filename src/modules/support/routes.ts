import type { FastifyInstance } from "fastify";
import { config } from "../../config.js";
import { query } from "../../db/pool.js";
import { Errors } from "../../errors.js";
import { buildFacts, loadOrderForCaller, persistDelay, type Facts } from "./facts.js";
import { askLlm, llmConfigured } from "./llm.js";
import { classifyIntent, ruleAnswer } from "./rules.js";
import { runTool, type ToolCtx } from "./tools.js";

const ACTIVE = ["PLACED", "ACCEPTED", "READY", "PICKED_UP"];

export async function supportRoutes(app: FastifyInstance) {
  app.post("/api/support/ask", {
    schema: {
      tags: ["support"],
      summary: "Ask about an order ('where is my order?', 'why is it late?')",
      description:
        "Answers are grounded in real order data fetched through tool calls. If `order_id` is omitted, " +
        "the customer's most recent active order is used. `mode` is `llm` or `rules`.",
      security: [{ bearer: [] }],
      body: {
        type: "object",
        required: ["question"],
        properties: {
          question: { type: "string", minLength: 1, maxLength: 500 },
          order_id: { type: "string", maxLength: 64 },
        },
      },
    },
    onRequest: app.requireRole("customer", "admin"),
  }, async (req) => {
    const { question, order_id } = req.body as { question: string; order_id?: string };
    const caller = { id: req.user.sub, role: req.user.role };
    const intent = classifyIntent(question);
    const ctx: ToolCtx = { caller, seen: new Map(), used: [] };

    // 1) Decide which order the question is about
    let order: any;
    if (order_id) {
      order = await loadOrderForCaller(caller, order_id);
    } else if (caller.role === "customer") {
      order = (await query(
        `SELECT * FROM orders WHERE customer_id = $1
          ORDER BY (status IN ('DELIVERED','CANCELLED')) ASC, created_at DESC LIMIT 1`, [caller.id]
      )).rows[0];
      if (!order) {
        return { answer: "You don't have any orders yet, so there is nothing to track.", intent, mode: "rules", order_id: null, tools_used: [], facts: null };
      }
    } else {
      throw Errors.validation("order_id is required");
    }

    // 2) LLM path, accepted only if it passes the grounding checks
    let answer: string | null = null;
    let mode: "llm" | "rules" = "rules";
    if (config.SUPPORT_MODE === "auto" && llmConfigured()) {
      try {
        const r = await askLlm(ctx, question, order.id);
        const real = r.order_id ? ctx.seen.get(r.order_id) : undefined;
        const grounded =
          ctx.used.includes("get_order_status") && !!real && r.status === real.status &&
          r.answer.length > 0 && (intent !== "why_late" || ctx.used.includes("get_delay_analysis"));
        if (grounded) { answer = r.answer.slice(0, 600); mode = "llm"; }
        else req.log.warn({ claimed: r.status, order_id: r.order_id, used: ctx.used }, "LLM answer failed grounding check; using rules");
      } catch (e) {
        req.log.warn({ err: (e as Error).message }, "llm failed, using rules");
      }
    }

    // 3) Rules path: the same tools, called by code
    if (mode === "rules") {
      ctx.used.length = 0;
      ctx.seen.clear();
      await runTool(ctx, "get_order_status", { order_id: order.id });
      if (intent === "why_late" || intent === "both") await runTool(ctx, "get_delay_analysis", { order_id: order.id });
    }

    const facts = ctx.seen.get(order.id) ?? (await buildFacts(order));
    if (mode === "rules") answer = ruleAnswer(intent, facts);
    await persistDelay(order.id, facts.delay);

    return {
      answer,
      intent,
      mode,
      order_id: order.id,
      tools_used: [...new Set(ctx.used)],
      facts: {
        status: facts.status,
        payment_status: facts.payment_status,
        rider_assigned: facts.rider_assigned,
        eta_seconds: facts.eta_seconds,
        rider_location_age_seconds: facts.rider_location_age_seconds,
        minutes_in_status: Math.round(facts.minutes_in_status * 10) / 10,
        delay: facts.delay,
      },
    };
  });

  // Ops: classify every active order
  app.get("/api/ops/delays", {
    schema: {
      tags: ["support"],
      summary: "Delay reasons across active orders (admin)",
      security: [{ bearer: [] }],
      querystring: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
          include_on_time: { type: "boolean", default: false },
        },
      },
    },
    onRequest: app.requireRole("admin"),
  }, async (req) => {
    const q = req.query as { limit: number; include_on_time: boolean };
    const orders = (await query(
      "SELECT * FROM orders WHERE status = ANY($1::text[]) ORDER BY created_at DESC LIMIT $2", [ACTIVE, q.limit]
    )).rows;

    const all: Facts[] = [];
    for (let i = 0; i < orders.length; i += 20) {
      const part = await Promise.all(orders.slice(i, i + 20).map(async (o) => {
        const f = await buildFacts(o);
        await persistDelay(o.id, f.delay);
        return f;
      }));
      all.push(...part);
    }

    const summary: Record<string, number> = {};
    for (const f of all) if (f.delay.delayed) summary[f.delay.reason_code] = (summary[f.delay.reason_code] ?? 0) + 1;

    return {
      generated_at: new Date().toISOString(),
      active_orders: all.length,
      delayed_orders: all.filter((f) => f.delay.delayed).length,
      summary,
      orders: all
        .filter((f) => f.delay.delayed || q.include_on_time)
        .map((f) => ({
          order_id: f.order_id,
          status: f.status,
          reason_code: f.delay.reason_code,
          delayed: f.delay.delayed,
          detail: f.delay.detail,
          minutes_in_status: Math.round(f.minutes_in_status * 10) / 10,
        })),
    };
  });
}