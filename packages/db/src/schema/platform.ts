/**
 * OnePMS platform (Super Admin): access codes that let a new hotel sign up.
 * The code itself is shown once when created; only its SHA-256 is stored.
 */
import { bigint, boolean, check, customType, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, id, tstz } from "./common.js";
import { organizations, properties, users } from "./org.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

export const accessCodes = pgTable("platform_access_codes", {
  id: id(),
  codeHash: text("code_hash").notNull(),
  /** Last 4 characters, to tell codes apart. */
  codeHint: text("code_hint").notNull(),
  /** Who it's for, e.g. "Budget Inn Dallas". */
  label: text("label").notNull(),
  /** Optional: only this email may sign up with it. */
  email: text("email"),
  planPriceCents: bigint("plan_price_cents", { mode: "number" }),
  expiresAt: tstz("expires_at"),
  /** active | used | revoked */
  status: text("status").notNull().default("active"),
  usedAt: tstz("used_at"),
  organizationId: uuid("organization_id").references(() => organizations.id),
  revokedAt: tstz("revoked_at"),
  revokedBy: uuid("revoked_by").references(() => users.id),
  revokeReason: text("revoke_reason"),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("platform_access_codes_hash_uq").on(t.codeHash),
  index("platform_access_codes_created_idx").on(t.createdAt),
  check("platform_access_codes_status_ck", sql`${t.status} in ('active','used','revoked')`),
]);

/**
 * Hotel subscription payments, paid to the OnePMS operator by hand
 * (cash, Cash App, Venmo, Zelle). A hotel reports one (pending) or the
 * Super Admin records one (confirmed). Confirming moves the hotel's
 * paid-through date forward by the months paid.
 */
export const platformPayments = pgTable("platform_payments", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  /** cash | cash_app | venmo | zelle | other */
  method: text("method").notNull(),
  months: integer("months").notNull().default(1),
  /** Transaction id / note from the app, e.g. the Venmo payment id. */
  reference: text("reference"),
  note: text("note"),
  /** pending (reported by the hotel) | confirmed | rejected */
  status: text("status").notNull().default("pending"),
  /** Paid period this payment added, set when confirmed (YYYY-MM-DD, inclusive). */
  periodFrom: text("period_from"),
  periodTo: text("period_to"),
  reportedBy: uuid("reported_by").references(() => users.id),
  confirmedBy: uuid("confirmed_by").references(() => users.id),
  confirmedAt: tstz("confirmed_at"),
  rejectReason: text("reject_reason"),
  /** Screenshot of the Cash App / Venmo / Zelle payment, sent by the hotel (JPEG/PNG/WebP, up to 5 MB). */
  proofImage: bytea("proof_image"),
  proofContentType: text("proof_content_type"),
  createdAt: createdAt(),
}, (t) => [
  index("platform_payments_org_idx").on(t.organizationId, t.createdAt),
  check("platform_payments_status_ck", sql`${t.status} in ('pending','confirmed','rejected')`),
  check("platform_payments_method_ck", sql`${t.method} in ('cash','cash_app','venmo','zelle','other')`),
  check("platform_payments_amount_ck", sql`${t.amountCents} > 0`),
  check("platform_payments_months_ck", sql`${t.months} between 1 and 24`),
]);

/** Platform-wide settings (one row, id 'main'): how hotels pay, reminder timing. */
export const platformSettings = pgTable("platform_settings", {
  id: text("id").primaryKey().default("main"),
  data: jsonb("data").notNull().default({}),
  updatedAt: tstz("updated_at"),
});

/** "Contact support" messages from hotel staff to the OnePMS operator. */
export const supportRequests = pgTable("support_requests", {
  id: id(),
  organizationId: uuid("organization_id").references(() => organizations.id),
  propertyId: uuid("property_id").references(() => properties.id),
  userId: uuid("user_id").references(() => users.id),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  email: text("email").notNull(),
  phone: text("phone"),
  /** question | problem | billing | feature | other */
  topic: text("topic").notNull().default("question"),
  reason: text("reason").notNull(),
  /** The screen they were on when they wrote. */
  page: text("page"),
  screenshot: bytea("screenshot"),
  screenshotContentType: text("screenshot_content_type"),
  /** open | answered | closed */
  status: text("status").notNull().default("open"),
  adminNote: text("admin_note"),
  handledBy: uuid("handled_by").references(() => users.id),
  handledAt: tstz("handled_at"),
  createdAt: createdAt(),
}, (t) => [
  index("support_requests_status_idx").on(t.status, t.createdAt),
  index("support_requests_org_idx").on(t.organizationId, t.createdAt),
  check("support_requests_status_ck", sql`${t.status} in ('open','answered','closed')`),
  check("support_requests_topic_ck", sql`${t.topic} in ('question','problem','billing','feature','other')`),
]);

/** The conversation on a support request: replies from the OnePMS team and from the hotel. */
export const supportMessages = pgTable("support_messages", {
  id: id(),
  requestId: uuid("request_id").notNull().references(() => supportRequests.id),
  /** True = written by the OnePMS team (Super Admin). */
  fromSupport: boolean("from_support").notNull(),
  userId: uuid("user_id").references(() => users.id),
  authorName: text("author_name").notNull(),
  body: text("body").notNull(),
  createdAt: createdAt(),
}, (t) => [index("support_messages_request_idx").on(t.requestId, t.createdAt)]);

/**
 * Messages from the public website (no sign-in): "Contact us" and privacy
 * requests (see / download / correct / delete my data, stop marketing email).
 * The Super Admin answers them in Super Admin → Website. Privacy requests
 * have a legal answer deadline, so the due date is stored.
 */
export const publicRequests = pgTable("public_requests", {
  id: id(),
  /** contact | privacy */
  kind: text("kind").notNull(),
  /** contact: sales | support | billing | legal | other. privacy: access | export | correct | delete | opt_out | other */
  topic: text("topic").notNull(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  phone: text("phone"),
  hotelName: text("hotel_name"),
  message: text("message").notNull(),
  /** open | in_progress | done | rejected */
  status: text("status").notNull().default("open"),
  adminNote: text("admin_note"),
  /** Privacy requests: answer by this date (45 days, the strictest common US deadline). */
  dueAt: tstz("due_at"),
  handledBy: uuid("handled_by").references(() => users.id),
  handledAt: tstz("handled_at"),
  ipAddress: text("ip_address"),
  createdAt: createdAt(),
}, (t) => [
  index("public_requests_status_idx").on(t.status, t.createdAt),
  check("public_requests_kind_ck", sql`${t.kind} in ('contact','privacy')`),
  check("public_requests_status_ck", sql`${t.status} in ('open','in_progress','done','rejected')`),
]);
