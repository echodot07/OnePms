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
import { sql } from "drizzle-orm";
import { createdAt, id, tstz, updatedAt } from "./common.js";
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
    /** The OnePMS record (room type / rate plan / list value id), so mapping never depends on a display name. */
    localId: uuid("local_id"),
    remoteCode: text("remote_code").notNull(),
    /** Rate mappings only: limit to one room type code ('' = all room types). */
    scope: text("scope").notNull().default(""),
    currency: text("currency"),
    /** Rate mappings: publish this rate's prices to SHR. */
    sendAri: boolean("send_ari").notNull().default(true),
    /** Which downstream channels this mapping is live on (expedia, booking_com ...). */
    channels: jsonb("channels").notNull().default([]),
    isActive: boolean("is_active").notNull().default(true),
    verifiedAt: tstz("verified_at"),
    updatedBy: uuid("updated_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Room types and rates map one-to-one (so outbound ARI is unambiguous);
    // several SHR sources/guarantees may point at one OnePMS list value.
    uniqueIndex("crs_mappings_local_uq").on(t.propertyId, t.crs, t.mappingType, t.localCode, t.scope).where(sql`mapping_type in ('room_type', 'rate_plan')`),
    uniqueIndex("crs_mappings_remote_uq").on(t.propertyId, t.crs, t.mappingType, t.remoteCode, t.scope),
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
    /** Environment when handled: simulate (queued before SHR was set up) | disabled | mock | shadow | uat | production. */
    mode: text("mode").notNull().default("simulate"),
    integrationId: uuid("integration_id").references(() => integrationConnections.id),
    /** SHR's reservation id (UniqueID) the message is about. */
    externalReservationId: text("external_reservation_id"),
    /** create | modify | cancel | ari_inventory | ari_rate | ari_restriction | fault | unknown ... */
    operation: text("operation"),
    /** SHA-256 of the SOAP body: a re-sent message is recognized, a changed one under the same id is refused. */
    payloadHash: text("payload_hash"),
    /** Request and response XML, with passwords and card numbers masked. */
    requestXml: text("request_xml"),
    responseXml: text("response_xml"),
    httpStatus: integer("http_status"),
    mappingResult: jsonb("mapping_result"),
    dbResult: jsonb("db_result"),
    /** Made by the mock test center (fake SHR). */
    isTest: boolean("is_test").notNull().default(false),
    processedAt: tstz("processed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("crs_messages_ext_uq").on(t.propertyId, t.crs, t.direction, t.externalMessageId),
    index("crs_messages_status_idx").on(t.propertyId, t.status, t.nextAttemptAt),
    index("crs_messages_conf_idx").on(t.propertyId, t.crsConfirmation),
    index("crs_messages_ext_res_idx").on(t.propertyId, t.externalReservationId),
    index("crs_messages_created_idx").on(t.propertyId, t.createdAt),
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

/**
 * Messages that failed for good, and mapping errors (unknown room / rate /
 * source / guarantee, bad data), with the fix staff applied.
 */
export const crsDeadLetters = pgTable(
  "crs_dead_letters",
  {
    id: id(),
    propertyId: uuid("property_id").references(() => properties.id),
    crsMessageId: uuid("crs_message_id").notNull().references(() => crsMessages.id),
    reason: text("reason").notNull(), // unknown_room_code, unknown_rate_code, unknown_source, unknown_guarantee, invalid_reservation, retries_exhausted ...
    /** The SHR code that couldn't be mapped. */
    remoteCode: text("remote_code"),
    externalReservationId: text("external_reservation_id"),
    detail: text("detail"),
    resolvedBy: uuid("resolved_by").references(() => users.id),
    resolution: text("resolution"), // reprocessed | manually_entered | ignored
    /** Why it was ignored (required; also in the change history). */
    resolutionNote: text("resolution_note"),
    resolvedAt: tstz("resolved_at"),
    createdAt: createdAt(),
  },
  (t) => [index("crs_dead_letters_open_idx").on(t.propertyId, t.resolvedAt)],
);

/**
 * One row per property per interface (SHR Generic HTNG). Passwords are
 * encrypted (AES-256-GCM) and never sent back to the browser.
 */
export const integrationConnections = pgTable(
  "integration_connections",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    integration: text("integration").notNull().default("shr_htng"),
    enabled: boolean("enabled").notNull().default(false),
    /** disabled | mock | shadow | uat | production */
    environment: text("environment").notNull().default("disabled"),
    hotelCode: text("hotel_code"),
    chainCode: text("chain_code"),
    /** SHR's own property id, when it differs from the hotel code. */
    remotePropertyId: text("remote_property_id"),
    /** OnePMS → SHR credentials. */
    username: text("username"),
    passwordEnc: text("password_enc"),
    /** OnePMS → SHR endpoint (UAT or production, per the environment). */
    endpoint: text("endpoint"),
    /** SHR → OnePMS credentials, checked on every inbound message. */
    inboundUsername: text("inbound_username"),
    inboundPasswordEnc: text("inbound_password_enc"),
    /** wsse_text | wsse_digest | basic */
    authMode: text("auth_mode").notNull().default("wsse_text"),
    /** Inbound calls only from these IPs (empty = any). */
    allowedIps: jsonb("allowed_ips").notNull().default([]),
    timeoutMs: integer("timeout_ms").notNull().default(30000),
    lastSuccessAt: tstz("last_success_at"),
    lastInboundAt: tstz("last_inbound_at"),
    lastReservationAt: tstz("last_reservation_at"),
    lastAriAt: tstz("last_ari_at"),
    lastError: text("last_error"),
    lastErrorAt: tstz("last_error_at"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    authFailures: integer("auth_failures").notNull().default(0),
    /** Set by "Reset SHR setup": Activity and health only look at messages from here on (older rows stay, append-only). */
    historyFrom: tstz("history_from"),
    uatCompletedAt: tstz("uat_completed_at"),
    uatCompletedBy: uuid("uat_completed_by").references(() => users.id),
    productionActivatedAt: tstz("production_activated_at"),
    productionActivatedBy: uuid("production_activated_by").references(() => users.id),
    updatedBy: uuid("updated_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("integration_connections_uq").on(t.propertyId, t.integration)],
);

/** Mock / UAT test history. Deleting a result never touches the message log or change history. */
export const integrationTestRuns = pgTable(
  "integration_test_runs",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    integrationId: uuid("integration_id").references(() => integrationConnections.id),
    environment: text("environment").notNull(),
    /** Groups the tests of one "Run all". */
    runGroup: uuid("run_group"),
    test: text("test").notNull(),
    result: text("result").notNull(), // passed | failed
    messageId: text("message_id"),
    /** No foreign key: mock reservations can be cleaned up; their test history stays. */
    reservationId: uuid("reservation_id"),
    durationMs: integer("duration_ms").notNull().default(0),
    failureReason: text("failure_reason"),
    /** Assertions, request/response XML (masked), parsed object, mapping and database result. */
    details: jsonb("details").notNull().default({}),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("integration_test_runs_idx").on(t.propertyId, t.createdAt)],
);

/** Certification checklist: latest result per test and environment. Never an official SHR approval. */
export const integrationCertificationResults = pgTable(
  "integration_certification_results",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    integrationId: uuid("integration_id").notNull().references(() => integrationConnections.id),
    environment: text("environment").notNull(), // mock | uat
    testKey: text("test_key").notNull(),
    status: text("status").notNull(), // passed | failed
    evidence: text("evidence"),
    testRunId: uuid("test_run_id"),
    recordedBy: uuid("recorded_by").references(() => users.id),
    recordedAt: createdAt(),
  },
  (t) => [uniqueIndex("integration_cert_uq").on(t.propertyId, t.integrationId, t.environment, t.testKey)],
);

/**
 * What OnePMS last queued for SHR, night by night (availability, prices,
 * restrictions). Every 5 minutes the current numbers are compared with this
 * and anything different is queued again, so SHR can't drift out of step.
 */
export const crsSyncState = pgTable("crs_sync_state", {
  propertyId: uuid("property_id").primaryKey().references(() => properties.id),
  /** First night of the snapshot arrays. */
  startDate: text("start_date").notNull(),
  /** { "avail:<roomTypeId>": [..per night..], "rate:<planId>:<roomTypeId>": [...], "restr:<roomTypeId>": [...] } */
  snapshot: jsonb("snapshot").notNull().default({}),
  checkedAt: tstz("checked_at").notNull(),
  lastQueuedAt: tstz("last_queued_at"),
  lastQueued: integer("last_queued").notNull().default(0),
});
