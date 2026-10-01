import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, tstz, updatedAt } from "./common.js";

/**
 * A customer account (one hotel). OnePMS is sold per hotel: exactly one
 * property per organization. Status and billing are kept by the Super Admin.
 */
export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  /** active | suspended (suspended: nobody in this account can sign in). */
  status: text("status").notNull().default("active"),
  suspendedAt: tstz("suspended_at"),
  suspendReason: text("suspend_reason"),
  /** Flat monthly price for this hotel, in cents (billing provider decided later). */
  planPriceCents: bigint("plan_price_cents", { mode: "number" }),
  /** trial | active | past_due | cancelled */
  billingStatus: text("billing_status").notNull().default("trial"),
  paidThrough: text("paid_through"),
  billingNotes: text("billing_notes"),
  /** The paid-through date a "expires in 7 days" email was sent for (so it's sent once). */
  renewalNoticeFor: text("renewal_notice_for"),
  /** The paid-through date an "expired" email was sent for. */
  expiredNoticeFor: text("expired_notice_for"),
  /** The Super Admin access code this account signed up with. */
  accessCodeId: uuid("access_code_id"),
  createdAt: createdAt(),
}, (t) => [
  check("organizations_status_ck", sql`${t.status} in ('active','suspended')`),
  check("organizations_billing_ck", sql`${t.billingStatus} in ('trial','active','past_due','cancelled')`),
]);

export const properties = pgTable(
  "properties",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    code: text("code").notNull(), // e.g. WELHAZ
    name: text("name").notNull(),
    timezone: text("timezone").notNull(), // IANA, e.g. America/Chicago
    currency: text("currency").notNull().default("USD"),
    shrChainCode: text("shr_chain_code"), // e.g. MSICI
    shrHotelCode: text("shr_hotel_code"),
    addressLine1: text("address_line1"),
    city: text("city"),
    region: text("region"),
    postalCode: text("postal_code"),
    country: text("country").default("US"),
    checkInTime: text("check_in_time").default("15:00"),
    checkOutTime: text("check_out_time").default("11:00"),
    nightAuditTime: text("night_audit_time").default("03:00"),
    /** Owner switch. Off = inventory never oversells, whatever the per-night limit says. */
    overbookingEnabled: boolean("overbooking_enabled").notNull().default(false),
    /** Close day runs by itself at nightAuditTime (hotel time). */
    autoCloseEnabled: boolean("auto_close_enabled").notNull().default(false),
    /** During the automatic close, arrivals that never came are marked no-show. */
    autoNoShow: boolean("auto_no_show").notNull().default(false),
    /** In-house rooms get a stayover clean every N nights (extended stay). */
    stayoverServiceDays: integer("stayover_service_days").notNull().default(7),
    /** Owner switch: every staff member must use two-factor sign-in. */
    mfaRequired: boolean("mfa_required").notNull().default(false),
    /** Owner setting: sign staff out after this many minutes without using OnePMS (0 = only the 12-hour limit). */
    idleSignOutMinutes: integer("idle_sign_out_minutes").notNull().default(120),
    defaultOverbookLimit: integer("default_overbook_limit").notNull().default(0),
    securityDepositCents: bigint("security_deposit_cents", { mode: "number" })
      .notNull()
      .default(10000),
    /** When the deposit is returned: after_checkout | after_inspection | manual. */
    depositReturnPolicy: text("deposit_return_policy").notNull().default("after_checkout"),
    settings: jsonb("settings").notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // One hotel per account.
  (t) => [uniqueIndex("properties_code_uq").on(t.code), uniqueIndex("properties_one_per_org_uq").on(t.organizationId)],
);

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    passwordHash: text("password_hash"), // argon2id; null when passkey-only
    mfaTotpSecretEnc: text("mfa_totp_secret_enc"), // encrypted at rest
    mfaEnabled: boolean("mfa_enabled").notNull().default(false),
    /** Secret shown during setup, until the first code is confirmed. */
    mfaPendingSecretEnc: text("mfa_pending_secret_enc"),
    /** Last accepted 30-second time step, so a code can't be reused. */
    mfaLastStep: bigint("mfa_last_step", { mode: "number" }),
    isActive: boolean("is_active").notNull().default(true),
    /** OnePMS platform operator: hands out access codes and manages hotel accounts. Belongs to no hotel. */
    isSuperAdmin: boolean("is_super_admin").notNull().default(false),
    /** Set after a Super Admin password reset: the user must choose a new password after signing in. */
    mustChangePassword: boolean("must_change_password").notNull().default(false),
    lastLoginAt: tstz("last_login_at"),
    /** The person's own screen choices (side menu items hidden, menu collapsed). */
    uiPrefs: jsonb("ui_prefs").notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("users_email_uq").on(t.email)],
);

/** One-time backup codes for two-factor sign-in (only hashes stored). */
export const mfaRecoveryCodes = pgTable(
  "mfa_recovery_codes",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    codeHash: text("code_hash").notNull(),
    usedAt: tstz("used_at"),
    createdAt: createdAt(),
  },
  (t) => [index("mfa_recovery_codes_user_idx").on(t.userId)],
);

export const passkeys = pgTable("passkeys", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id),
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  signCount: bigint("sign_count", { mode: "number" }).notNull().default(0),
  label: text("label"),
  createdAt: createdAt(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    tokenHash: text("token_hash").notNull().unique(), // only the hash is stored
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    expiresAt: tstz("expires_at").notNull(),
    revokedAt: tstz("revoked_at"),
    /** Last time the person actually used OnePMS (typing, clicking). Background refreshes don't count. */
    lastSeenAt: tstz("last_seen_at").defaultNow(),
    /** Settlement was opened with the password again at this time (it locks again after the hotel's idle limit). */
    settlementUnlockedAt: tstz("settlement_unlocked_at"),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const roles = pgTable(
  "roles",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    name: text("name").notNull(), // Owner, Manager, Front Desk, Housekeeping, Maintenance, Night Auditor
    description: text("description"),
  },
  (t) => [uniqueIndex("roles_org_name_uq").on(t.organizationId, t.name)],
);

/** Fixed catalog of permission codes, e.g. "folio.refund", "rate.override". */
export const permissions = pgTable("permissions", {
  code: text("code").primaryKey(),
  description: text("description").notNull(),
  requiresApproval: boolean("requires_approval").notNull().default(false),
});

export const rolePermissions = pgTable(
  "role_permissions",
  {
    roleId: uuid("role_id").notNull().references(() => roles.id),
    permissionCode: text("permission_code").notNull().references(() => permissions.code),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionCode] })],
);

/** A user's access to one property, with one role there. */
export const memberships = pgTable(
  "memberships",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    roleId: uuid("role_id").notNull().references(() => roles.id),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("memberships_user_property_uq").on(t.userId, t.propertyId)],
);

export const approvalStatus = pgEnum("approval_status", ["pending", "approved", "denied", "expired"]);

/** Manager sign-off for refunds, big discounts, tax changes and overrides. */
export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    permissionCode: text("permission_code").notNull().references(() => permissions.code),
    requestedBy: uuid("requested_by").notNull().references(() => users.id),
    decidedBy: uuid("decided_by").references(() => users.id),
    status: approvalStatus("status").notNull().default("pending"),
    subjectType: text("subject_type").notNull(), // e.g. "payment_transaction"
    subjectId: uuid("subject_id"),
    reason: text("reason").notNull(),
    details: jsonb("details").notNull().default({}),
    decidedAt: tstz("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [index("approvals_property_status_idx").on(t.propertyId, t.status)],
);
