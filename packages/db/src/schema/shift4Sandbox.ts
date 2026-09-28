/**
 * Shift4 Developer Sandbox (dev.shift4.com test keys, api.shift4.com).
 * A separate system from the Shift4 PMS certification interface
 * (Client GUID / Auth Token / api.shift4test.com): nothing is shared.
 * Test mode only; no card number, CVV, track or PIN data is ever stored.
 */
import { boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { cents, createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { reservations } from "./reservations.js";
import { guests } from "./guests.js";
import { folios } from "./finance.js";

/** Keys typed in the app (environment variables win). Encrypted; only a masked hint is readable. */
export const shift4SandboxSettings = pgTable("shift4_sandbox_settings", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  secretKeyEnc: text("secret_key_enc"),
  secretKeyHint: text("secret_key_hint"),
  publicKeyEnc: text("public_key_enc"),
  publicKeyHint: text("public_key_hint"),
  /** OnePMS's own webhook URL token (Shift4 doesn't sign webhooks): only its SHA-256 is kept. */
  webhookTokenHash: text("webhook_token_hash"),
  webhookTokenHint: text("webhook_token_hint"),
  webhookTokenAt: tstz("webhook_token_at"),
  lastSuccessAt: tstz("last_success_at"),
  lastWebhookAt: tstz("last_webhook_at"),
  lastError: text("last_error"),
  lastErrorAt: tstz("last_error_at"),
  updatedBy: uuid("updated_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("shift4_sandbox_settings_property_uq").on(t.propertyId), uniqueIndex("shift4_sandbox_webhook_token_uq").on(t.webhookTokenHash)]);

/** Every sandbox object OnePMS created: charges (authorizations and sales), refunds, tokens, customers. */
export const shift4SandboxTransactions = pgTable("shift4_sandbox_transactions", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  /** charge | refund | token | customer */
  kind: text("kind").notNull(),
  /** authorization | sale | capture | refund | token | customer (what OnePMS asked for) */
  operation: text("operation").notNull(),
  /** Shift4's object id (e.g. the charge id). Null until Shift4 answers. */
  shift4Id: text("shift4_id"),
  parentId: uuid("parent_id"),
  /** Duplicate protection: one row per OnePMS request; also sent to Shift4 as Idempotency-Key. */
  requestKey: text("request_key").notNull(),
  amountCents: cents("amount_cents"),
  currency: text("currency").notNull().default("USD"),
  captured: boolean("captured"),
  capturedCents: cents("captured_cents"),
  refundedCents: cents("refunded_cents"),
  /** succeeded | failed | unknown | pending | created */
  status: text("status").notNull(),
  failureCode: text("failure_code"),
  failureMessage: text("failure_message"),
  cardBrand: text("card_brand"),
  cardLast4: text("card_last4"),
  /** Masked Shift4 token / customer / card id for display (not a card number). */
  reference: text("reference"),
  httpStatus: integer("http_status"),
  /** The original request (token id, amount, currency), encrypted: an UNKNOWN charge is checked by re-sending it with the same Idempotency-Key, which Shift4 answers from its record instead of charging again. */
  requestEnc: text("request_enc"),
  needsReconciliation: boolean("needs_reconciliation").notNull().default(false),
  reconciledAt: tstz("reconciled_at"),
  /** Created time of the last webhook event applied (older events never overwrite newer state). */
  lastEventAt: tstz("last_event_at"),
  reservationId: uuid("reservation_id").references(() => reservations.id),
  folioId: uuid("folio_id").references(() => folios.id),
  guestId: uuid("guest_id").references(() => guests.id),
  correlationId: text("correlation_id").notNull(),
  /** Made through the offline fake sandbox (automated tests / Test Center "fake") rather than Shift4's sandbox. */
  fake: boolean("fake").notNull().default(false),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("shift4_sbx_txn_property_idx").on(t.propertyId, t.createdAt),
  index("shift4_sbx_txn_shift4_idx").on(t.propertyId, t.shift4Id),
  uniqueIndex("shift4_sbx_txn_request_uq").on(t.propertyId, t.requestKey),
  check("shift4_sbx_txn_kind_ck", sql`${t.kind} in ('charge','refund','token','customer')`),
  check("shift4_sbx_txn_status_ck", sql`${t.status} in ('succeeded','failed','unknown','pending','created')`),
]);

/** Webhook deliveries. One row per Shift4 event id; repeats only raise delivery_count. */
export const shift4SandboxWebhookEvents = pgTable("shift4_sandbox_webhook_events", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  eventId: text("event_id").notNull(),
  eventType: text("event_type"),
  eventCreatedAt: tstz("event_created_at"),
  /** received | processed | ignored | rejected | failed */
  status: text("status").notNull().default("received"),
  /** True once the event was fetched back from Shift4 with the secret key (the documented way to trust it). */
  verified: boolean("verified").notNull().default(false),
  deliveryCount: integer("delivery_count").notNull().default(1),
  objectId: text("object_id"),
  transactionId: uuid("transaction_id").references(() => shift4SandboxTransactions.id),
  reservationId: uuid("reservation_id").references(() => reservations.id),
  folioId: uuid("folio_id").references(() => folios.id),
  guestId: uuid("guest_id").references(() => guests.id),
  payloadSanitized: jsonb("payload_sanitized"),
  error: text("error"),
  sourceIp: text("source_ip"),
  correlationId: text("correlation_id"),
  fake: boolean("fake").notNull().default(false),
  receivedAt: tstz("received_at").notNull().defaultNow(),
  lastDeliveryAt: tstz("last_delivery_at").notNull().defaultNow(),
  processedAt: tstz("processed_at"),
}, (t) => [
  uniqueIndex("shift4_sbx_event_uq").on(t.propertyId, t.eventId),
  index("shift4_sbx_event_received_idx").on(t.propertyId, t.receivedAt),
  check("shift4_sbx_event_status_ck", sql`${t.status} in ('received','processed','ignored','rejected','failed')`),
]);
