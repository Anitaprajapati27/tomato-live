import type { Role } from "../auth/plugin.js";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type ActorRole = Role | "system";

export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

// Who may request each target status
export const ALLOWED_ROLES: Record<OrderStatus, ActorRole[]> = {
  PLACED: [],
  ACCEPTED: ["restaurant", "admin", "system"],
  READY: ["restaurant", "admin"],
  PICKED_UP: ["rider", "admin"],
  DELIVERED: ["rider", "admin"],
  CANCELLED: ["customer", "restaurant", "admin"],
};

// From which states each role may cancel
export const CANCELLABLE_BY: Partial<Record<ActorRole, OrderStatus[]>> = {
  customer: ["PLACED"],
  restaurant: ["PLACED", "ACCEPTED", "READY"],
  admin: ["PLACED", "ACCEPTED", "READY"],
};