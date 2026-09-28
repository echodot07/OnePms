/**
 * Front-desk stations and the hardware attached to them (payment terminal,
 * ID scanner, signature pad, key encoder, printer), plus what the hardware
 * produced: ID scans, room keys and phone-capture links.
 *
 * Nothing here is "connected" until a real vendor adapter confirms it.
 * Test-mode devices are always labelled as such.
 */
import { boolean, date, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { rooms } from "./rooms.js";
import { guests } from "./guests.js";
import { reservations } from "./reservations.js";

export const stations = pgTable(
  "stations",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    code: text("code").notNull(), // FD1
    name: text("name").notNull(), // Front Desk 1
    location: text("location"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("stations_code_uq").on(t.propertyId, t.code)],
);

/**
 * kind: payment_terminal | id_scanner | signature_pad | key_encoder | printer | call_accounting
 * adapter: which OnePMS connector talks to it ("test" until a vendor adapter exists)
 * status: not_verified | online | offline | error | test
 */
export const devices = pgTable(
  "devices",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    stationId: uuid("station_id").references(() => stations.id),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    adapter: text("adapter").notNull().default("test"),
    manufacturer: text("manufacturer"),
    model: text("model"),
    serialNumber: text("serial_number"),
    /** usb | network | cloud | bluetooth | keyboard */
    connection: text("connection").notNull().default("usb"),
    /** IP/host, COM port, or the processor's terminal id. */
    address: text("address"),
    status: text("status").notNull().default("not_verified"),
    lastCheckedAt: tstz("last_checked_at"),
    lastError: text("last_error"),
    settings: jsonb("settings").notNull().default({}),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("devices_station_idx").on(t.propertyId, t.stationId)],
);

/** Append-only history: tests, assignments, errors, scans, payments, keys, signatures. */
export const deviceEvents = pgTable(
  "device_events",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    deviceId: uuid("device_id").references(() => devices.id),
    stationId: uuid("station_id").references(() => stations.id),
    event: text("event").notNull(), // test | assigned | unassigned | error | scan | payment | key | signature | created | updated
    ok: boolean("ok").notNull().default(true),
    message: text("message").notNull(),
    details: jsonb("details").notNull().default({}),
    userId: uuid("user_id").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("device_events_device_idx").on(t.deviceId, t.createdAt), index("device_events_station_idx").on(t.stationId, t.createdAt)],
);

/**
 * One row per connector (keys, signatures, call_accounting, id_scan,
 * settlement): chosen provider, test/live mode and non-secret options.
 * Vendor secrets are sealed (AES-256-GCM) and never sent to the browser.
 */
export const interfaceSettings = pgTable(
  "interface_settings",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    kind: text("kind").notNull(),
    provider: text("provider").notNull().default("none"),
    mode: text("mode").notNull().default("off"), // off | test | live
    settings: jsonb("settings").notNull().default({}),
    secretEnc: text("secret_enc"),
    updatedBy: uuid("updated_by").references(() => users.id),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("interface_settings_uq").on(t.propertyId, t.kind)],
);

/** Encrypted files (ID images, signatures). Kept in the database, sealed. */
export const secureFiles = pgTable("secure_files", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  purpose: text("purpose").notNull(), // id_image | signature
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  dataEnc: text("data_enc").notNull(),
  retainUntil: date("retain_until", { mode: "string" }),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
});

/**
 * Secure phone link: staff shows a QR code, the phone opens a one-time page
 * (no sign-in) that can only send an ID scan or a signature to this session.
 * Only a hash of the token is stored.
 */
export const captureSessions = pgTable(
  "capture_sessions",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    purpose: text("purpose").notNull(), // id_scan | signature
    tokenHash: text("token_hash").notNull(),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    guestId: uuid("guest_id").references(() => guests.id),
    stationId: uuid("station_id").references(() => stations.id),
    /** For signatures: the document waiting to be signed. */
    details: jsonb("details").notNull().default({}),
    status: text("status").notNull().default("waiting"), // waiting | received | used | cancelled | expired
    resultId: uuid("result_id"),
    expiresAt: tstz("expires_at").notNull(),
    usedAt: tstz("used_at"),
    createdBy: uuid("created_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("capture_sessions_token_uq").on(t.tokenHash)],
);

/**
 * An ID read by a scanner or phone, waiting for an employee to review.
 * Sensitive fields (full ID number, date of birth, address) are sealed in
 * fieldsEnc; only safe summary fields are stored in the clear.
 */
export const idScans = pgTable(
  "id_scans",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    source: text("source").notNull(), // scanner | phone | keyboard | test
    deviceId: uuid("device_id").references(() => devices.id),
    stationId: uuid("station_id").references(() => stations.id),
    captureSessionId: uuid("capture_session_id").references(() => captureSessions.id),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    guestId: uuid("guest_id").references(() => guests.id),
    status: text("status").notNull().default("pending_review"), // pending_review | approved | rejected
    firstName: text("first_name"),
    lastName: text("last_name"),
    idType: text("id_type"),
    issuingRegion: text("issuing_region"),
    numberLast4: text("number_last4"),
    expiresOn: date("expires_on", { mode: "string" }),
    fieldsEnc: text("fields_enc").notNull(),
    imageFileId: uuid("image_file_id").references(() => secureFiles.id),
    warnings: jsonb("warnings").notNull().default([]),
    testMode: boolean("test_mode").notNull().default(false),
    scannedBy: uuid("scanned_by").references(() => users.id),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    reviewedAt: tstz("reviewed_at"),
    rejectReason: text("reject_reason"),
    createdAt: createdAt(),
  },
  (t) => [index("id_scans_reservation_idx").on(t.reservationId), index("id_scans_guest_idx").on(t.guestId)],
);

/** Append-only: every key made, duplicated, updated or cancelled. */
export const keyEvents = pgTable(
  "key_events",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    deviceId: uuid("device_id").references(() => devices.id),
    stationId: uuid("station_id").references(() => stations.id),
    action: text("action").notNull(), // new | duplicate | extend | revoke
    trigger: text("trigger").notNull().default("manual"), // check_in | room_move | extension | check_out | manual
    keyCount: integer("key_count").notNull().default(0),
    validFrom: tstz("valid_from"),
    expiresAt: tstz("expires_at"),
    ok: boolean("ok").notNull(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref"),
    message: text("message").notNull(),
    testMode: boolean("test_mode").notNull().default(false),
    issuedBy: uuid("issued_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("key_events_reservation_idx").on(t.reservationId, t.createdAt)],
);
