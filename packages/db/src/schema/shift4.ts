/**
 * Shift4 integration (not certified): connection per hotel, merchant Access
 * Tokens (encrypted), Commerce Engine devices, every Shift4 transaction and
 * API call (sanitized), errors, and the certification workspace.
 * Nothing here stores a card number, CVV, track or PIN data.
 */
import { boolean, check, date, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { cents, createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { reservations } from "./reservations.js";
import { guests } from "./guests.js";
import { folios, paymentTransactions } from "./finance.js";
import { stations } from "./devices.js";

export const shift4Connections = pgTable("shift4_connections", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  /** mock | certification | production */
  environment: text("environment").notNull().default("mock"),
  /** commerce_engine_cloud | host_direct | hybrid | utg | commerce_engine_onprem */
  method: text("method").notNull().default("commerce_engine_cloud"),
  timeoutSeconds: integer("timeout_seconds").notNull().default(60),
  productionEnabledAt: tstz("production_enabled_at"),
  productionEnabledBy: uuid("production_enabled_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("shift4_connections_property_uq").on(t.propertyId),
  check("shift4_connections_env_ck", sql`${t.environment} in ('mock','certification','production')`),
  check("shift4_connections_method_ck", sql`${t.method} in ('commerce_engine_cloud','host_direct','hybrid','utg','commerce_engine_onprem')`),
  check("shift4_connections_prod_ck", sql`${t.environment} <> 'production' or ${t.productionEnabledAt} is not null`),
]);

/** One active Access Token per hotel and environment. Encrypted; only a masked hint is readable. */
export const shift4MerchantTokens = pgTable("shift4_merchant_tokens", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  environment: text("environment").notNull(),
  accessTokenEnc: text("access_token_enc").notNull(),
  /** e.g. "••••3f9a": enough to tell tokens apart in the history. */
  tokenHint: text("token_hint"),
  correlationId: text("correlation_id"),
  obtainedBy: uuid("obtained_by").references(() => users.id),
  obtainedAt: tstz("obtained_at").notNull().defaultNow(),
  revokedAt: tstz("revoked_at"),
  revokedBy: uuid("revoked_by").references(() => users.id),
  revokeReason: text("revoke_reason"),
}, (t) => [uniqueIndex("shift4_tokens_active_uq").on(t.propertyId, t.environment).where(sql`revoked_at is null`)]);

/** Commerce Engine terminals. Entered by hand until Shift4 documents provisioning. */
export const shift4Devices = pgTable("shift4_devices", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  terminalId: text("terminal_id").notNull(),
  name: text("name").notNull(),
  location: text("location"),
  stationId: uuid("station_id").references(() => stations.id),
  /** unknown | online | offline */
  status: text("status").notNull().default("unknown"),
  lastSeenAt: tstz("last_seen_at"),
  environment: text("environment").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  isTest: boolean("is_test").notNull().default(true),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("shift4_devices_terminal_uq").on(t.propertyId, t.environment, t.terminalId)]);

/** Every Shift4 payment operation and its outcome. */
export const shift4Transactions = pgTable("shift4_transactions", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  /** The OnePMS payment this belongs to (null for tests run outside a folio). */
  paymentTransactionId: uuid("payment_transaction_id").references(() => paymentTransactions.id),
  /** authorization | incremental | capture | sale | refund | void | lookup */
  operation: text("operation").notNull(),
  /** Duplicate protection: "<operation>:<OnePMS idempotency key>". The same request never reaches Shift4 twice. */
  requestKey: text("request_key"),
  invoice: text("invoice"),
  parentInvoice: text("parent_invoice"),
  amountCents: cents("amount_cents"),
  approvedCents: cents("approved_cents"),
  currency: text("currency").notNull().default("USD"),
  cardBrand: text("card_brand"),
  cardLast4: text("card_last4"),
  /** Masked token reference for display. */
  tokenRef: text("token_ref"),
  /** Shift4 GTV token (not a card number), encrypted: needed to refund or charge the same card. */
  tokenEnc: text("token_enc"),
  /** approved | partial | declined | error | unknown */
  status: text("status").notNull(),
  needsReconciliation: boolean("needs_reconciliation").notNull().default(false),
  reconciledAt: tstz("reconciled_at"),
  reconciledBy: uuid("reconciled_by").references(() => users.id),
  responseCode: text("response_code"),
  responseText: text("response_text"),
  httpStatus: integer("http_status"),
  environment: text("environment").notNull(),
  deviceId: uuid("device_id").references(() => shift4Devices.id),
  employeeId: uuid("employee_id").references(() => users.id),
  correlationId: text("correlation_id").notNull(),
  isTest: boolean("is_test").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("shift4_txn_property_idx").on(t.propertyId, t.createdAt),
  index("shift4_txn_invoice_idx").on(t.propertyId, t.invoice),
  uniqueIndex("shift4_txn_request_uq").on(t.propertyId, t.requestKey).where(sql`request_key is not null`),
]);

export const shift4TransactionLinks = pgTable("shift4_transaction_links", {
  id: id(),
  transactionId: uuid("transaction_id").notNull().references(() => shift4Transactions.id),
  reservationId: uuid("reservation_id").references(() => reservations.id),
  folioId: uuid("folio_id").references(() => folios.id),
  guestId: uuid("guest_id").references(() => guests.id),
}, (t) => [index("shift4_links_txn_idx").on(t.transactionId), index("shift4_links_res_idx").on(t.reservationId)]);

/** Every call to Shift4 (or the mock), sanitized. Append-only. */
export const shift4ActivityLogs = pgTable("shift4_activity_logs", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  actorSystem: text("actor_system"),
  operation: text("operation").notNull(),
  environment: text("environment").notNull(),
  /** credentials | transaction | invoice | device | test */
  endpointCategory: text("endpoint_category").notNull(),
  method: text("method"),
  path: text("path"),
  invoice: text("invoice"),
  reservationId: uuid("reservation_id"),
  folioId: uuid("folio_id"),
  amountCents: cents("amount_cents"),
  deviceId: uuid("device_id"),
  httpStatus: integer("http_status"),
  result: text("result").notNull(),
  durationMs: integer("duration_ms"),
  retryCount: integer("retry_count").notNull().default(0),
  /** Developer Sandbox webhook event this entry belongs to. */
  webhookEventId: text("webhook_event_id"),
  correlationId: text("correlation_id").notNull(),
  requestSanitized: jsonb("request_sanitized"),
  responseSanitized: jsonb("response_sanitized"),
  isTest: boolean("is_test").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [index("shift4_activity_property_idx").on(t.propertyId, t.createdAt), index("shift4_activity_corr_idx").on(t.correlationId)]);

export const shift4Errors = pgTable("shift4_errors", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  transactionId: uuid("transaction_id").references(() => shift4Transactions.id),
  /** null = PMS interface (mock / certification / production); "sandbox" = Developer Sandbox. */
  environment: text("environment"),
  sandboxTransactionId: uuid("sandbox_transaction_id"),
  correlationId: text("correlation_id"),
  /** auth_failure | token_revoked | declined | invalid_request | timeout | device_unavailable | communication | http_4xx | http_5xx | unknown_result | duplicate_prevented | refund_failed | capture_failed | incremental_failed | partial_approval | tls */
  kind: text("kind").notNull(),
  message: text("message").notNull(),
  operation: text("operation"),
  /** Only lookups are retried automatically; payments never are. */
  retryable: boolean("retryable").notNull().default(false),
  isTest: boolean("is_test").notNull().default(false),
  resolvedAt: tstz("resolved_at"),
  resolvedBy: uuid("resolved_by").references(() => users.id),
  resolution: text("resolution"),
  createdAt: createdAt(),
}, (t) => [index("shift4_errors_open_idx").on(t.propertyId, t.resolvedAt)]);

/** Test catalog: OnePMS's internal tests plus items imported from the API Analyst's official script. */
export const shift4CertificationTests = pgTable("shift4_certification_tests", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  key: text("key").notNull(),
  section: text("section").notNull(),
  label: text("label").notNull(),
  /** internal | script */
  source: text("source").notNull().default("script"),
  scriptRef: text("script_ref"),
  description: text("description"),
  requiresDevice: boolean("requires_device").notNull().default(false),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("shift4_cert_tests_uq").on(t.propertyId, t.key)]);

export const shift4CertificationRuns = pgTable("shift4_certification_runs", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  testKey: text("test_key").notNull(),
  /** mock | certification | manual (a script item recorded by hand) */
  mode: text("mode").notNull(),
  /** passed | failed | blocked */
  result: text("result").notNull(),
  details: jsonb("details"),
  evidence: text("evidence"),
  correlationId: text("correlation_id"),
  shift4TransactionId: uuid("shift4_transaction_id").references(() => shift4Transactions.id),
  reservationId: uuid("reservation_id"),
  folioId: uuid("folio_id"),
  durationMs: integer("duration_ms"),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
}, (t) => [index("shift4_cert_runs_idx").on(t.propertyId, t.testKey, t.createdAt), check("shift4_cert_runs_result_ck", sql`${t.result} in ('passed','failed','blocked')`)]);

export const shift4CertificationStatus = pgTable("shift4_certification_status", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  /** not_started | development | ready | in_progress | changes_required | approved | production_enabled */
  status: text("status").notNull().default("development"),
  analystName: text("analyst_name"),
  caseRef: text("case_ref"),
  scriptReceived: boolean("script_received").notNull().default(false),
  startDate: date("start_date", { mode: "string" }),
  approvalDate: date("approval_date", { mode: "string" }),
  approvedBy: text("approved_by"),
  notes: text("notes"),
  /** Checklist items (key → { done, at, by }). */
  checklist: jsonb("checklist").notNull().default({}),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("shift4_cert_status_property_uq").on(t.propertyId),
  check("shift4_cert_status_ck", sql`${t.status} in ('not_started','development','ready','in_progress','changes_required','approved','production_enabled')`),
  check("shift4_cert_approved_ck", sql`${t.status} not in ('approved','production_enabled') or (${t.approvalDate} is not null and ${t.analystName} is not null and ${t.approvedBy} is not null)`),
]);
