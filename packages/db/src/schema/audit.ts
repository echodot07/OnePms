import {
  bigserial,
  date,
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

// ---------------------------------------------------------------- Business date & night audit

/** One row per property: the hotel's current business date. */
export const businessDates = pgTable("business_dates", {
  propertyId: uuid("property_id")
    .primaryKey()
    .references(() => properties.id),
  currentDate: date("current_date", { mode: "string" }).notNull(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

export const nightAuditStatus = pgEnum("night_audit_status", [
  "scheduled",
  "running",
  "blocked", // a pre-check failed; manager alerted
  "failed", // error; safe to re-run
  "completed",
]);

export const nightAudits = pgTable(
  "night_audits",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    businessDate: date("business_date", { mode: "string" }).notNull(),
    status: nightAuditStatus("status").notNull().default("scheduled"),
    mode: text("mode").notNull().default("automatic"), // automatic | manual
    startedBy: uuid("started_by").references(() => users.id),
    startedAt: tstz("started_at"),
    completedAt: tstz("completed_at"),
    /** Totals snapshot: rooms sold, revenue, tax, payments, occupancy, ADR. */
    summary: jsonb("summary"),
    /** Storage key of the generated PDF/CSV audit package. */
    packageStorageKey: text("package_storage_key"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("night_audits_date_uq").on(t.propertyId, t.businessDate)],
);

/** Each step of the audit, so a re-run can skip what already finished. */
export const nightAuditSteps = pgTable(
  "night_audit_steps",
  {
    id: id(),
    nightAuditId: uuid("night_audit_id").notNull().references(() => nightAudits.id),
    step: text("step").notNull(), // pre_check_arrivals, post_room_tax, no_shows, shift_check, settlement, advance_date, package
    status: text("status").notNull(), // pending | running | passed | failed | blocked | skipped
    attempt: integer("attempt").notNull().default(1),
    details: jsonb("details").notNull().default({}),
    startedAt: tstz("started_at"),
    finishedAt: tstz("finished_at"),
  },
  (t) => [uniqueIndex("night_audit_steps_uq").on(t.nightAuditId, t.step, t.attempt)],
);

/**
 * Night audit reports as they were when the day closed. Append-only; a
 * re-run adds version 2, 3 … instead of changing version 1.
 */
export const reportArchives = pgTable(
  "report_archives",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    businessDate: date("business_date", { mode: "string" }).notNull(),
    reportId: text("report_id").notNull(),
    version: integer("version").notNull().default(1),
    data: jsonb("data").notNull(),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("report_archives_uq").on(t.propertyId, t.businessDate, t.reportId, t.version)],
);

// ---------------------------------------------------------------- Audit log & idempotency

/**
 * Append-only record of who did what. UPDATE/DELETE blocked by trigger.
 * Each row stores the previous row's hash, so tampering is detectable.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    propertyId: uuid("property_id").references(() => properties.id),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    actorSystem: text("actor_system"),
    action: text("action").notNull(), // reservation.create, folio.refund, rate.update, user.login ...
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id"),
    before: jsonb("before"),
    after: jsonb("after"),
    ipAddress: text("ip_address"),
    approvalId: uuid("approval_id"),
    prevHash: text("prev_hash"),
    hash: text("hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_log_subject_idx").on(t.subjectType, t.subjectId),
    index("audit_log_property_time_idx").on(t.propertyId, t.createdAt),
  ],
);

/** Remembers API requests by key so a double-click or retry returns the first result. */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    lockedUntil: tstz("locked_until"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("idempotency_keys_pk").on(t.propertyId, t.key)],
);

// ---------------------------------------------------------------- Previous-PMS migration

export const importBatches = pgTable("import_batches", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  sourceSystem: text("source_system").notNull().default("jonas_chorum"),
  fileName: text("file_name").notNull(),
  /** SHA-256 of the original export; the file itself is kept unchanged. */
  fileSha256: text("file_sha256").notNull(),
  entity: text("entity").notNull(), // guests, reservations, folios, deposits, rates ...
  rowCount: integer("row_count").notNull(),
  /** Control totals from the source, e.g. { "balance_cents": 123456 }. */
  sourceTotals: jsonb("source_totals").notNull().default({}),
  importedTotals: jsonb("imported_totals"),
  status: text("status").notNull().default("staged"), // staged | validated | imported | rejected
  headers: jsonb("headers").notNull().default([]),
  /** OnePMS field → column name in the export. */
  mapping: jsonb("mapping").notNull().default({}),
  options: jsonb("options").notNull().default({}),
  /** Where the untouched original file is kept. */
  originalFile: text("original_file"),
  importedBy: uuid("imported_by").references(() => users.id),
  importedAt: tstz("imported_at"),
  createdAt: createdAt(),
});

/** Raw rows exactly as exported, plus the mapped OnePMS record. */
export const importStagingRows = pgTable(
  "import_staging_rows",
  {
    id: id(),
    importBatchId: uuid("import_batch_id").notNull().references(() => importBatches.id),
    rowNumber: integer("row_number").notNull(),
    raw: jsonb("raw").notNull(),
    sourceKey: text("source_key"), // previous-PMS record id
    targetTable: text("target_table"),
    targetId: uuid("target_id"),
    status: text("status").notNull().default("staged"), // staged | mapped | imported | error | skipped
    errors: jsonb("errors"),
  },
  (t) => [
    uniqueIndex("import_staging_rows_uq").on(t.importBatchId, t.rowNumber),
    index("import_staging_rows_source_idx").on(t.sourceKey),
  ],
);

/**
 * "Forgot password": a 6-digit code emailed to the account (typed into
 * OnePMS, so there is no link a fake site could copy). Only its SHA-256 is
 * stored; it expires after 30 minutes, works once, and allows 5 tries.
 */
export const passwordResets = pgTable("password_resets", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"),
  /** Wrong codes typed; after 5 the code stops working. */
  attempts: integer("attempts").notNull().default(0),
  ipAddress: text("ip_address"),
  createdAt: createdAt(),
}, (t) => [index("password_resets_user_idx").on(t.userId, t.createdAt)]);

/**
 * Server errors, grouped (same error + place = one row with a count), for
 * Super Admin → Errors. Built in instead of an outside service, so no hotel
 * or guest data leaves the server. Never holds request bodies.
 */
export const errorEvents = pgTable("error_events", {
  id: id(),
  fingerprint: text("fingerprint").notNull().unique(),
  message: text("message").notNull(),
  method: text("method"),
  route: text("route"),
  stack: text("stack"),
  count: integer("count").notNull().default(1),
  firstSeenAt: createdAt(),
  lastSeenAt: tstz("last_seen_at").notNull().defaultNow(),
  /** Set when the Super Admin marks it fixed; a new occurrence clears it. */
  resolvedAt: tstz("resolved_at"),
}, (t) => [index("error_events_last_idx").on(t.lastSeenAt)]);
