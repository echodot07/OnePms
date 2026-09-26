/**
 * Emails the night audit report after Close day. One row per day in
 * outbound_emails, so it's sent once; failures are retried by the scheduler
 * (every 15 minutes, up to 5 tries) and can be resent from Night Audit.
 */
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../mfa.js";
import { explainMailError, type MailSender, type SmtpConfig } from "../integrations/email.js";
import { auditReportCsvs, auditReportSubject, buildAuditReport, renderAuditReportHtml, type AuditReport } from "./auditReport.js";

export const MAX_TRIES = 5;
const RETRY_MS = 15 * 60_000;
type MailCtx = { db: Db; secrets: SecretBox; mail: MailSender };

export async function emailSettingsOf(db: Db, propertyId: string) {
  const [row] = await db.select().from(s.emailSettings).where(eq(s.emailSettings.propertyId, propertyId));
  return row ?? null;
}

/** SMTP settings ready to use, or why they aren't. */
export function smtpConfig(ctx: Pick<MailCtx, "secrets">, st: typeof s.emailSettings.$inferSelect | null): SmtpConfig | string {
  if (!st?.smtpHost) return "Email isn't set up yet. Add the email server in Settings → Email.";
  const from = st.fromAddress || st.smtpUser;
  if (!from) return "Add a 'From' email address in Settings → Email.";
  let password: string | null = null;
  if (st.smtpPasswordEnc) {
    try { password = ctx.secrets.open(st.smtpPasswordEnc); } catch { return "The saved email password can't be read. Enter it again in Settings → Email."; }
  }
  return { host: st.smtpHost, port: st.smtpPort, secure: st.smtpSecure, user: st.smtpUser, password, from, fromName: st.fromName };
}

export function reportMessage(r: AuditReport, to: string[]) {
  const t = r.columns.today;
  const text = [
    `${r.hotel} — Night Audit Report for ${r.businessDate}`,
    `Occupancy ${t.stats.occupancy.toFixed(2)}% (${t.stats.roomsSold} of ${t.rooms.total} rooms)`,
    `Room revenue $${(t.revenue.roomNet / 100).toFixed(2)} · ADR $${(t.stats.adrNet / 100).toFixed(2)} · RevPAR $${(t.stats.revparNet / 100).toFixed(2)}`,
    `Payments $${(t.payments.total / 100).toFixed(2)} · Taxes $${(t.revenue.taxNet / 100).toFixed(2)}`,
    "Open this email in HTML to see the full managers report, forecast and department audit. CSV copies are attached.",
  ].join("\n");
  return { to, subject: auditReportSubject(r), html: renderAuditReportHtml(r), text, attachments: auditReportCsvs(r) };
}

/** After Close day: add the day's report to the queue (only when the hotel switched it on). */
export async function queueAuditReport(db: Db, propertyId: string, businessDate: string, opts: { requestedBy?: string | null; resend?: boolean } = {}) {
  const st = await emailSettingsOf(db, propertyId);
  if (!opts.resend && !st?.auditReportEnabled) return null;
  const values = { propertyId, kind: "night_audit_report", businessDate, recipients: st?.auditReportRecipients ?? [], status: "pending", attempts: 0, lastError: null, requestedBy: opts.requestedBy ?? null };
  const [row] = opts.resend
    ? await db.insert(s.outboundEmails).values(values).onConflictDoUpdate({ target: [s.outboundEmails.propertyId, s.outboundEmails.kind, s.outboundEmails.businessDate], set: values }).returning()
    : await db.insert(s.outboundEmails).values(values).onConflictDoNothing().returning();
  return row ?? null;
}

let inflight: Promise<unknown> = Promise.resolve();
/** Tests: wait for background sends to finish. */
export const emailIdle = () => inflight;

/** Sends queued reports (and retries failed ones that are due). Safe to call often. */
export function deliverPending(ctx: MailCtx, only?: { id: string }) {
  const run = inflight.then(() => deliver(ctx, only)).catch(() => []);
  inflight = run;
  return run;
}

async function deliver(ctx: MailCtx, only?: { id: string }) {
  const { db } = ctx;
  const due = only
    ? await db.select().from(s.outboundEmails).where(eq(s.outboundEmails.id, only.id))
    : await db.select().from(s.outboundEmails).where(and(eq(s.outboundEmails.kind, "night_audit_report"), or(
        eq(s.outboundEmails.status, "pending"),
        and(inArray(s.outboundEmails.status, ["failed", "sending"]), lt(s.outboundEmails.attempts, MAX_TRIES), lt(s.outboundEmails.lastAttemptAt, new Date(Date.now() - RETRY_MS))),
      )));
  const results: { id: string; status: string; error: string | null }[] = [];
  for (const row of due) {
    // Claim it, so two runs can't both send the same email.
    const [claimed] = await db.update(s.outboundEmails).set({ status: "sending", attempts: sql`${s.outboundEmails.attempts} + 1`, lastAttemptAt: new Date() })
      .where(and(eq(s.outboundEmails.id, row.id), eq(s.outboundEmails.status, row.status))).returning();
    if (!claimed) continue;
    const st = await emailSettingsOf(db, row.propertyId);
    const cfg = smtpConfig(ctx, st);
    const to = st?.auditReportRecipients?.length ? st.auditReportRecipients : row.recipients;
    let status = "sent", error: string | null = null, subject = row.subject;
    if (typeof cfg === "string") { status = "not_configured"; error = cfg; }
    else if (!to.length) { status = "not_configured"; error = "Add who should get the report in Settings → Email."; }
    else {
      try {
        const report = await buildAuditReport(db, row.propertyId, row.businessDate!);
        const msg = reportMessage(report, to);
        subject = msg.subject;
        await ctx.mail.send(cfg, msg);
      } catch (e) {
        status = "failed";
        error = explainMailError(e, cfg);
      }
    }
    await db.update(s.outboundEmails).set({ status, lastError: error, subject, recipients: to, ...(status === "sent" ? { sentAt: new Date() } : {}) }).where(eq(s.outboundEmails.id, row.id));
    // Tell managers once when it first fails, and again when it gives up (not on every retry).
    if (status !== "sent" && !only && (claimed.attempts === 1 || claimed.attempts >= MAX_TRIES || status === "not_configured")) {
      const last = status === "not_configured" || claimed.attempts >= MAX_TRIES;
      await db.insert(s.notifications).values({
        propertyId: row.propertyId, audiencePermission: "night_audit.run", severity: last ? "critical" : "warning",
        title: `Night audit email for ${row.businessDate} wasn't sent`, body: `${error ?? ""}${last ? "" : " OnePMS will try again every 15 minutes."}`, linkPath: "#/audit",
      });
    }
    results.push({ id: row.id, status, error });
  }
  return results;
}
