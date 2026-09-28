/**
 * Hotel website + booking engine (public page at /h/<slug>).
 * Content and booking rules are edited by the hotel; photos are stored here.
 */
import { boolean, check, customType, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, id, tstz } from "./common.js";
import { properties, users } from "./org.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

export const propertyWebsites = pgTable("property_websites", {
  propertyId: uuid("property_id").primaryKey().references(() => properties.id),
  /** Public address: /h/<slug>. Lowercase letters, numbers and dashes. */
  slug: text("slug").notNull(),
  published: boolean("published").notNull().default(false),
  headline: text("headline"),
  about: text("about"),
  phone: text("phone"),
  email: text("email"),
  address: text("address"),
  amenities: jsonb("amenities").notNull().default([]),
  policies: text("policies"),
  accentColor: text("accent_color").notNull().default("#2563eb"),
  heroImageId: uuid("hero_image_id"),
  /** roomTypeId → { description, imageId } */
  roomTypes: jsonb("room_types").notNull().default({}),
  /** Booking engine */
  bookingEnabled: boolean("booking_enabled").notNull().default(true),
  /** Guest must give a card (saved with Shift4) to book. */
  cardRequired: boolean("card_required").notNull().default(true),
  /** Rate codes sold online; empty = BAR. */
  ratePlanIds: jsonb("rate_plan_ids").notNull().default([]),
  minLeadDays: integer("min_lead_days").notNull().default(0),
  maxNights: integer("max_nights").notNull().default(30),
  maxAdults: integer("max_adults").notNull().default(4),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: tstz("updated_at"),
}, (t) => [
  uniqueIndex("property_websites_slug_uq").on(t.slug),
  check("property_websites_slug_ck", sql`${t.slug} ~ '^[a-z0-9][a-z0-9-]{1,40}$'`),
]);

export const websiteImages = pgTable("website_images", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  contentType: text("content_type").notNull(),
  data: bytea("data").notNull(),
  bytes: integer("bytes").notNull(),
  caption: text("caption"),
  /** Shown in the gallery (room photos can be hidden from it). */
  inGallery: boolean("in_gallery").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
}, (t) => [
  index("website_images_property_idx").on(t.propertyId, t.sortOrder),
  check("website_images_type_ck", sql`${t.contentType} in ('image/jpeg','image/png','image/webp')`),
]);
