/**
 * OnePMS platform (Super Admin): access codes that let a new hotel sign up.
 * The code itself is shown once when created; only its SHA-256 is stored.
 */
import { bigint, check, index, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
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
