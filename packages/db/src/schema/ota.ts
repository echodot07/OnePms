/**
 * Direct OTA connections (Expedia, Booking.com), prepared for when OnePMS is
 * an approved connectivity partner. Only "off" and "test" exist: nothing is
 * sent to an OTA until partner approval and certification (then a live mode is added).
 */
import { check, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, id, tstz } from "./common.js";
import { properties, users } from "./org.js";

export const otaConnections = pgTable("ota_connections", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  /** expedia | booking_com */
  channel: text("channel").notNull(),
  /** off | test */
  mode: text("mode").notNull().default("off"),
  /** The hotel's id at the OTA (Expedia property id / Booking.com hotel id). */
  otaHotelId: text("ota_hotel_id"),
  /** roomTypeId → OTA room id */
  roomMap: jsonb("room_map").notNull().default({}),
  /** ratePlanId → OTA rate plan id */
  rateMap: jsonb("rate_map").notNull().default({}),
  notes: text("notes"),
  lastTestAt: tstz("last_test_at"),
  lastTestResult: text("last_test_result"),
  updatedBy: uuid("updated_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: tstz("updated_at"),
}, (t) => [
  uniqueIndex("ota_connections_property_channel_uq").on(t.propertyId, t.channel),
  check("ota_connections_channel_ck", sql`${t.channel} in ('expedia','booking_com')`),
  check("ota_connections_mode_ck", sql`${t.mode} in ('off','test')`),
]);
