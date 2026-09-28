import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, id, updatedAt } from "./common.js";
import { properties, users } from "./org.js";

export const roomTypes = pgTable(
  "room_types",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    code: text("code").notNull(), // QBSK, QBSKA, DQBSK, PQSK
    name: text("name").notNull(),
    maxOccupancy: integer("max_occupancy").notNull().default(2),
    isAccessible: boolean("is_accessible").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
  },
  (t) => [uniqueIndex("room_types_property_code_uq").on(t.propertyId, t.code)],
);

export const housekeepingStatus = pgEnum("housekeeping_status", [
  "clean",
  "dirty",
  "inspected",
  "in_progress",
]);

export const roomServiceStatus = pgEnum("room_service_status", [
  "in_service",
  "out_of_order", // not sellable, removed from inventory
  "out_of_service", // sellable later today, not removed from inventory
]);

export const rooms = pgTable(
  "rooms",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roomTypeId: uuid("room_type_id").notNull().references(() => roomTypes.id),
    number: text("number").notNull(), // "307"
    floor: integer("floor"),
    housekeepingStatus: housekeepingStatus("housekeeping_status").notNull().default("clean"),
    serviceStatus: roomServiceStatus("service_status").notNull().default("in_service"),
    notes: text("notes"),
    isActive: boolean("is_active").notNull().default(true),
    /** Removed for good: hidden everywhere, kept only so history still shows the number. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // A removed room's number can be used again.
    uniqueIndex("rooms_property_number_uq").on(t.propertyId, t.number).where(sql`removed_at is null`),
    index("rooms_type_idx").on(t.roomTypeId),
  ],
);

/** Append-only history of every room status change. */
export const roomStatusHistory = pgTable(
  "room_status_history",
  {
    id: id(),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    housekeepingStatus: housekeepingStatus("housekeeping_status"),
    serviceStatus: roomServiceStatus("service_status"),
    changedBy: uuid("changed_by").references(() => users.id),
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (t) => [index("room_status_history_room_idx").on(t.roomId, t.createdAt)],
);
