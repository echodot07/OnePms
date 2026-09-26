import { boolean, date, index, integer, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";

/**
 * Outgoing email (SMTP) for one hotel, and who gets the night audit report.
 * The SMTP password is encrypted at rest and never sent back to the browser.
 */
export const emailSettings = pgTable("email_settings", {
  propertyId: uuid("property_id").primaryKey().references(() => properties.id),
  /** Send the night audit report after every Close day. */
  auditReportEnabled: boolean("audit_report_enabled").notNull().default(false),
  /** Who gets it (one address per entry). */
  auditReportRecipients: text("audit_report_recipients").array().notNull().default([]),
  smtpHost: text("smtp_host"),
  smtpPort: integer("smtp_port").notNull().default(587),
  /** true = SSL from the start (port 465); false = STARTTLS (port 587). */
  smtpSecure: boolean("smtp_secure").notNull().default(false),
  smtpUser: text("smtp_user"),
  smtpPasswordEnc: text("smtp_password_enc"),
  fromAddress: text("from_address"),
  fromName: text("from_name"),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: updatedAt(),
});

/** Every email OnePMS sends. One row per report per day, so it's never sent twice; failed ones are retried. */
export const outboundEmails = pgTable(
  "outbound_emails",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    kind: text("kind").notNull(), // night_audit_report | test
    /** The business date the report is for. */
    businessDate: date("business_date", { mode: "string" }),
    recipients: text("recipients").array().notNull().default([]),
    subject: text("subject").notNull().default(""),
    status: text("status").notNull().default("pending"), // pending | sent | failed | not_configured
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    lastAttemptAt: tstz("last_attempt_at"),
    sentAt: tstz("sent_at"),
    requestedBy: uuid("requested_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("outbound_emails_report_uq").on(t.propertyId, t.kind, t.businessDate),
    index("outbound_emails_status_idx").on(t.status),
  ],
);
