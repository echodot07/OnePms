/**
 * SHR Windsurfer connector tables. OnePMS publishes ARI to SHR, and SHR
 * distributes to Expedia / Booking.com / brand site. Reservations arrive
 * from SHR. Everything is logged; nothing is processed twice.
 */
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, tstz } from "./common.js";
import { properties, users } from "./org.js";
import { reservations } from "./reservations.js";

/** OnePMS code <-> SHR code for room types, rates, sources, markets, guarantees, cancellations. */
export const crsMappings = pgTable(
  "crs_mappings",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    crs: text("crs").notNull().default("shr"),
    mappingType: text("mapping_type").notNull(), // room_type | rate_plan | source | market | guarantee | cancel_policy
    localCode: text("local_code").notNull(),
    remoteCode: text("remote_code").notNull(),
    /** Which downstream channels this mapping is live on (expedia, booking_com ...). */
    channels: jsonb("channels").notNull().default([]),
    isActive: boolean("is_active").notNull().default(true),
    verifiedAt: tstz("verified_at"),
    updatedBy: uuid("updated_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("crs_mappings_local_uq").on(t.propertyId, t.crs, t.mappingType, t.localCode),
    uniqueIndex("crs_mappings_remote_uq").on(t.propertyId, t.crs, t.mappingType, t.remoteCode),
  ],
);

export const crsDirection = pgEnum("crs_direction", ["inbound", "outbound"]);

export const crsMessageStatus = pgEnum("crs_message_status", [
  "received", // inbound, stored, not processed yet
  "queued", // outbound, waiting to send
  "processing",
  "succeeded",
  "failed_retrying",
  "dead_letter", // gave up; staff must resolve
  "ignored_duplicate",
]);

export const crsMessages = pgTable(
  "crs_messages",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    crs: text("crs").notNull().default("shr"),
    direction: crsDirection("direction").notNull(),
    messageType: text("message_type").notNull(), // res_new | res_modify | res_cancel | ari_rate | ari_avail | ari_restriction
    /** SHR's message id (inbound) or ours (outbound). Unique = no double processing. */
    externalMessageId: text("external_message_id").notNull(),
    correlationId: text("correlation_id"),
    crsConfirmation: text("crs_confirmation"),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    status: crsMessageStatus("status").notNull(),
    payload: jsonb("payload").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at"),
    lastError: text("last_error"),
    mode: text("mode").notNull().default("simulate"), // simulate | sandbox | production
    processedAt: tstz("processed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("crs_messages_ext_uq").on(t.propertyId, t.crs, t.direction, t.externalMessageId),
    index("crs_messages_status_idx").on(t.propertyId, t.status, t.nextAttemptAt),
    index("crs_messages_conf_idx").on(t.propertyId, t.crsConfirmation),
  ],
);

/** Every send/receive attempt with the raw request and response. */
export const crsDeliveryAttempts = pgTable(
  "crs_delivery_attempts",
  {
    id: id(),
    crsMessageId: uuid("crs_message_id").notNull().references(() => crsMessages.id),
    attemptNumber: integer("attempt_number").notNull(),
    httpStatus: integer("http_status"),
    requestBody: text("request_body"),
    responseBody: text("response_body"),
    error: text("error"),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [index("crs_delivery_attempts_msg_idx").on(t.crsMessageId)],
);

/** Messages that failed for good, with the fix staff applied. */
export const crsDeadLetters = pgTable("crs_dead_letters", {
  id: id(),
  crsMessageId: uuid("crs_message_id").notNull().references(() => crsMessages.id),
  reason: text("reason").notNull(), // unmapped_room_type, validation_error, retries_exhausted ...
  resolvedBy: uuid("resolved_by").references(() => users.id),
  resolution: text("resolution"), // reprocessed | manually_entered | ignored
  resolvedAt: tstz("resolved_at"),
  createdAt: createdAt(),
});
