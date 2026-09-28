/**
 * OnePMS platform (Super Admin): access codes that let a new hotel sign up.
 * The code itself is shown once when created; only its SHA-256 is stored.
 */
import { bigint, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, id, tstz } from "./common.js";
import { organizations, users } from "./org.js";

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
