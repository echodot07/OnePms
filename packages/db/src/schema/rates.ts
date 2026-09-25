import {
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { cents, createdAt, id, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { roomTypes } from "./rooms.js";

export const ratePlans = pgTable(
  "rate_plans",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    code: text("code").notNull(), // BAR, WEEKLY, AAA, CORP-XYZ
    name: text("name").notNull(),
    /** Derived plans follow a parent: e.g. AAA = BAR minus 10%. */
    parentRatePlanId: uuid("parent_rate_plan_id"),
    derivedPercent: integer("derived_percent"), // -10 = 10% off parent
    derivedAmountCents: cents("derived_amount_cents"),
    cancellationPolicy: text("cancellation_policy"),
    guaranteePolicy: text("guarantee_policy"),
    isPublic: boolean("is_public").notNull().default(true),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("rate_plans_property_code_uq").on(t.propertyId, t.code)],
);

/** Price for one room type, one rate plan, one night. */
export const dailyRates = pgTable(
  "daily_rates",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    ratePlanId: uuid("rate_plan_id").notNull().references(() => ratePlans.id),
    roomTypeId: uuid("room_type_id").notNull().references(() => roomTypes.id),
    stayDate: date("stay_date", { mode: "string" }).notNull(),
    amountCents: cents("amount_cents").notNull(),
    updatedBy: uuid("updated_by").references(() => users.id),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("daily_rates_uq").on(t.ratePlanId, t.roomTypeId, t.stayDate),
    check("daily_rates_amount_positive", sql`${t.amountCents} >= 0`),
  ],
);

/** Min stay, closed-to-arrival/departure and stop-sell per night. */
export const rateRestrictions = pgTable(
  "rate_restrictions",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roomTypeId: uuid("room_type_id").notNull().references(() => roomTypes.id),
    /** Null = applies to every rate plan for this room type. */
    ratePlanId: uuid("rate_plan_id").references(() => ratePlans.id),
    stayDate: date("stay_date", { mode: "string" }).notNull(),
    minStay: integer("min_stay"),
    maxStay: integer("max_stay"),
    closedToArrival: boolean("closed_to_arrival").notNull().default(false),
    closedToDeparture: boolean("closed_to_departure").notNull().default(false),
    stopSell: boolean("stop_sell").notNull().default(false),
    updatedBy: uuid("updated_by").references(() => users.id),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("rate_restrictions_uq")
      .on(t.roomTypeId, t.stayDate, t.ratePlanId)
      .nullsNotDistinct(),
  ],
);

/**
 * Sellable count per room type per night. Reservations lock these rows
 * (SELECT ... FOR UPDATE) so two clerks can't sell the last room.
 */
export const roomTypeInventory = pgTable(
  "room_type_inventory",
  {
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roomTypeId: uuid("room_type_id").notNull().references(() => roomTypes.id),
    stayDate: date("stay_date", { mode: "string" }).notNull(),
    physicalRooms: integer("physical_rooms").notNull(),
    outOfOrder: integer("out_of_order").notNull().default(0),
    sold: integer("sold").notNull().default(0),
    /** Extra rooms a manager allows to be oversold. Default 0 = no overbooking. */
    overbookLimit: integer("overbook_limit").notNull().default(0),
    /** Rooms offered to SHR/OTAs; null = everything available. */
    channelAllotment: integer("channel_allotment"),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("room_type_inventory_pk").on(t.roomTypeId, t.stayDate),
    index("room_type_inventory_property_date_idx").on(t.propertyId, t.stayDate),
    check(
      "room_type_inventory_no_oversell",
      sql`${t.sold} <= ${t.physicalRooms} - ${t.outOfOrder} + ${t.overbookLimit}`,
    ),
    check("room_type_inventory_nonneg", sql`${t.sold} >= 0 AND ${t.outOfOrder} >= 0`),
  ],
);

export const channelCode = pgEnum("channel_code", [
  "direct",
  "walk_in",
  "phone",
  "shr_brand",
  "expedia",
  "booking_com",
  "other_ota",
  "gds",
]);
