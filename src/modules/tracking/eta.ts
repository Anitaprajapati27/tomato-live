import { config } from "../../config.js";

export type LatLng = { lat: number; lng: number };

const ROAD_FACTOR = 1.3; // straight-line distance underestimates real roads

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

export function computeEta(
  status: string, rider: LatLng | null, pickup: LatLng, drop: LatLng
): { seconds: number | null; distanceKm: number | null } {
  if (status === "DELIVERED") return { seconds: 0, distanceKm: 0 };
  if (!rider || (status !== "READY" && status !== "PICKED_UP")) return { seconds: null, distanceKm: null };

  const straight = status === "PICKED_UP"
    ? haversineKm(rider, drop)
    : haversineKm(rider, pickup) + haversineKm(pickup, drop);
  const km = straight * ROAD_FACTOR;
  return {
    seconds: Math.round((km / config.RIDER_AVG_SPEED_KMH) * 3600),
    distanceKm: Math.round(km * 100) / 100,
  };
}