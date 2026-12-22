export type DelayInput = {
  status: string;
  payment_status: string;
  rider_assigned: boolean;
  minutes_in_status: number;
  minutes_since_assigned: number | null;
  offers: { expired: number; declined: number; open: number };
  riders_nearby: number | null;
  rider_location_stale: boolean | null;
};

export type Delay = {
  delayed: boolean;
  reason_code: string;
  detail: string;
  threshold_minutes: number | null;
};

export const THRESHOLDS = { PAYMENT: 5, PREP: 25, FIND_RIDER: 3, PICKUP: 12, TRANSIT: 35 };

const none = (detail: string): Delay => ({ delayed: false, reason_code: "NONE", detail, threshold_minutes: null });
const late = (code: string, detail: string, threshold: number): Delay => ({
  delayed: true, reason_code: code, detail, threshold_minutes: threshold,
});
const m = (x: number) => Math.round(x);

export function classifyDelay(f: DelayInput): Delay {
  const T = THRESHOLDS;
  switch (f.status) {
    case "PLACED":
      if (f.payment_status !== "PAID" && f.minutes_in_status > T.PAYMENT)
        return late("PAYMENT_PENDING", `unpaid for ${m(f.minutes_in_status)} min`, T.PAYMENT);
      return none("waiting for payment or acceptance, within normal time");

    case "ACCEPTED":
      if (f.minutes_in_status > T.PREP)
        return late("RESTAURANT_PREP_DELAY", `preparing for ${m(f.minutes_in_status)} min`, T.PREP);
      return none("being prepared, within normal time");

    case "READY":
      if (!f.rider_assigned) {
        if (f.minutes_in_status <= T.FIND_RIDER) return none("finding a rider, within normal time");
        const code =
          f.offers.expired + f.offers.declined > 0 ? "RIDER_NOT_ACCEPTING"
          : f.riders_nearby === 0 ? "NO_RIDERS_NEARBY"
          : "ALL_RIDERS_BUSY";
        return late(code, `ready for ${m(f.minutes_in_status)} min without a rider`, T.FIND_RIDER);
      }
      if (f.rider_location_stale)
        return late("RIDER_UNREACHABLE", "no recent location update from the rider", 1);
      if ((f.minutes_since_assigned ?? 0) > T.PICKUP)
        return late("RIDER_SLOW_TO_PICKUP", `rider assigned ${m(f.minutes_since_assigned ?? 0)} min ago, not picked up`, T.PICKUP);
      return none("rider is heading to the restaurant, within normal time");

    case "PICKED_UP":
      if (f.rider_location_stale)
        return late("RIDER_UNREACHABLE", "no recent location update from the rider", 1);
      if (f.minutes_in_status > T.TRANSIT)
        return late("DELIVERY_TAKING_LONG", `picked up ${m(f.minutes_in_status)} min ago`, T.TRANSIT);
      return none("on the way, within normal time");

    default:
      return none(`order is ${f.status}`);
  }
}