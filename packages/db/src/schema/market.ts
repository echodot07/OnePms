/**
 * Nearby hotels' prices (Google Hotels via SerpApi), one row per hotel per
 * night searched. Used by Revenue to compare and suggest prices by location.
 */
import { date, integer, jsonb, pgTable, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { id, tstz } from "./common.js";
import { properties } from "./org.js";

export const marketRates = pgTable("market_rates", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  stayDate: date("stay_date", { mode: "string" }).notNull(),
  adults: integer("adults").notNull().default(2),
  /** [{ token, name, lat, lng, distanceMiles, hotelClass, rating, reviews, priceCents, link, type }] */
  hotels: jsonb("hotels").notNull().default([]),
  fetchedAt: tstz("fetched_at").notNull(),
}, (t) => [uniqueIndex("market_rates_property_date_uq").on(t.propertyId, t.stayDate, t.adults)]);
