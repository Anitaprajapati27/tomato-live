import type { Facts } from "./facts.js";

export type Intent = "where_is_order" | "why_late" | "both" | "other";

export function classifyIntent(q: string): Intent {
  const s = q.toLowerCase();
  const late = /\b(late|delay|delayed|slow|why|taking (so |too )?long|still not|not (yet )?(arrived|here)|hasn'?t arrived|stuck)\b/.test(s);
  const where = /\b(where|track|tracking|location|status|eta|when|how long|how far|arrive|arriving|update)\b/.test(s);
  if (late && where) return "both";
  if (late) return "why_late";
  if (where) return "where_is_order";
  return "other";
}

const min = (m: number) => `${Math.max(1, Math.round(m))} min`;
const etaText = (s: number) => `about ${Math.max(1, Math.round(s / 60))} min`;

function statusLine(f: Facts): string {
  switch (f.status) {
    case "PLACED":
      return f.payment_status === "PAID"
        ? "Your order is placed and waiting for the restaurant to accept it."
        : "Your order is placed and we are waiting for your payment to be confirmed.";
    case "ACCEPTED":
      return "The restaurant has accepted your order and is preparing it.";
    case "READY":
      if (!f.rider_assigned) return "Your food is ready and we are finding a rider for it.";
      if (f.eta_seconds === null)
        return "A rider has been assigned, but I don't have a live location for them right now, so I can't give you an ETA.";
      return `A rider is heading to the restaurant to pick up your order. Estimated arrival at your place: ${etaText(f.eta_seconds)}.`;
    case "PICKED_UP":
      return f.eta_seconds === null
        ? "Your order has been picked up and is on the way, but I don't have a live rider location right now, so I can't give you an ETA."
        : `Your order has been picked up and is on the way. Estimated arrival: ${etaText(f.eta_seconds)}.`;
    case "DELIVERED":
      return "Your order has been delivered.";
    case "CANCELLED":
      return "Your order was cancelled.";
    default:
      return `Your order status is ${f.status}.`;
  }
}

function lateLine(f: Facts): string {
  const d = f.delay;
  if (f.status === "DELIVERED") return "It has already been delivered, so there is no delay to explain.";
  if (f.status === "CANCELLED") return "The order was cancelled, so it is not in progress.";
  if (!d.delayed) return `It doesn't look delayed: it has been ${min(f.minutes_in_status)} in this stage, which is within the normal range.`;
  switch (d.reason_code) {
    case "PAYMENT_PENDING": return "We haven't received confirmation of your payment yet, so the restaurant hasn't been able to start.";
    case "RESTAURANT_PREP_DELAY": return `The restaurant accepted your order ${min(f.minutes_in_status)} ago and is still preparing it, which is longer than usual.`;
    case "NO_RIDERS_NEARBY": return "Your food is ready, but there are no riders online near the restaurant right now. We keep trying.";
    case "ALL_RIDERS_BUSY": return "Your food is ready, but the riders nearby are all carrying their maximum number of orders.";
    case "RIDER_NOT_ACCEPTING": return "We offered your order to nearby riders but none has accepted yet. We are offering it to the next one.";
    case "RIDER_SLOW_TO_PICKUP": return `A rider was assigned ${min(f.minutes_since_assigned ?? 0)} ago but has not picked up your order yet.`;
    case "RIDER_UNREACHABLE": return `We haven't had a location update from your rider for ${f.rider_location_age_seconds ?? "a while"} seconds, so I can't give a reliable ETA.`;
    case "DELIVERY_TAKING_LONG": return `Your order was picked up ${min(f.minutes_in_status)} ago and is taking longer than usual to arrive.`;
    default: return d.detail;
  }
}

export function ruleAnswer(intent: Intent, f: Facts): string {
  const parts: string[] = [];
  if (intent !== "why_late") parts.push(statusLine(f));
  if (intent === "why_late" || intent === "both") parts.push(lateLine(f));
  if (intent === "other") parts.push("I can tell you where your order is and why it might be late.");
  return parts.join(" ");
}