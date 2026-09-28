/**
 * Email settings (SMTP + who gets the night audit report), the report itself
 * (on screen, print, CSV) and resending it.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays } from "../domain/dates.js";
import { auditReportCsvs, buildAuditReport, renderAuditReportHtml } from "../domain/auditReport.js";
import { EMAIL_REPORT_CHOICES, buildReportEmail, deliverPending, emailSettingsOf, queueAuditReport, smtpConfig } from "../domain/reportMail.js";
import { ADMIN_SECTIONS, adminFromProperty } from "../domain/adminSettings.js";
import { explainMailError } from "../integrations/email.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Email = z.string().trim().toLowerCase().email("isn't a valid email address");

const SettingsBody = z.object({
  auditReportEnabled: z.boolean(),
  auditReportRecipients: z.array(Email).max(20),
  smtpHost: z.string().trim().max(200).nullable(),
  smtpPort: z.number().int().min(1).max(65535),
  smtpSecure: z.boolean(),
  smtpUser: z.string().trim().max(200).nullable(),
  /** Omit to keep the saved password; "" removes it. */
  smtpPassword: z.string().max(500).optional(),
  fromAddress: Email.nullable().or(z.literal("").transform(() => null)),
  fromName: z.string().trim().max(100).nullable(),
  /** Which reports go in the email, and how. Omit to keep what's saved. */
  reports: ADMIN_SECTIONS.reportEmail.schema.optional(),
}).strict();

export const emailRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const bdOf = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };
  const recent = (propertyId: string) => db.select().from(s.outboundEmails).where(eq(s.outboundEmails.propertyId, propertyId))
    .orderBy(desc(s.outboundEmails.createdAt)).limit(20);

  app.get("/settings/email", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const st = await emailSettingsOf(db, auth.propertyId);
    const { smtpPasswordEnc, ...safe } = st ?? { smtpPasswordEnc: null };
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return {
      settings: st ? { ...safe, passwordSaved: !!smtpPasswordEnc } : {
        auditReportEnabled: false, auditReportRecipients: [], smtpHost: null, smtpPort: 587, smtpSecure: false, smtpUser: null, fromAddress: null, fromName: null, passwordSaved: false,
      },
      reports: adminFromProperty(p!, "reportEmail"), reportChoices: EMAIL_REPORT_CHOICES,
      history: await recent(auth.propertyId),
    };
  });

  app.put("/settings/email", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const b = SettingsBody.parse(req.body);
    const recipients = [...new Set(b.auditReportRecipients)];
    if (b.auditReportEnabled && !recipients.length) throw new HttpError(400, "Add at least one email address to send the report to");
    if (b.auditReportEnabled && !b.smtpHost) throw new HttpError(400, "Add the email server (SMTP) before switching the report on");
    // Gmail and Microsoft sign in with the whole address, and show app passwords with spaces ("abcd efgh ijkl mnop").
    const bigProvider = /(^|\.)(gmail\.com|googlemail\.com|office365\.com|outlook\.com)$/i.test(b.smtpHost ?? "");
    if (bigProvider && b.smtpUser && !b.smtpUser.includes("@")) {
      throw new HttpError(400, `The username must be the full email address (for example ${b.fromAddress ?? "name@gmail.com"}), not just "${b.smtpUser}"`);
    }
    if (bigProvider && b.smtpPassword) b.smtpPassword = b.smtpPassword.replace(/\s+/g, "");
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.emailSettings).where(eq(s.emailSettings.propertyId, auth.propertyId));
      const values = {
        auditReportEnabled: b.auditReportEnabled, auditReportRecipients: recipients, smtpHost: b.smtpHost || null, smtpPort: b.smtpPort, smtpSecure: b.smtpSecure,
        smtpUser: b.smtpUser || null, fromAddress: b.fromAddress, fromName: b.fromName || null, updatedBy: auth.user.id, updatedAt: new Date(),
        ...(b.smtpPassword !== undefined ? { smtpPasswordEnc: b.smtpPassword ? ctx.secrets.seal(b.smtpPassword) : null } : {}),
      };
      await tx.insert(s.emailSettings).values({ propertyId: auth.propertyId, ...values }).onConflictDoUpdate({ target: s.emailSettings.propertyId, set: values });
      if (b.reports) {
        const known = new Set(EMAIL_REPORT_CHOICES.map((c) => c.id));
        const unknown = b.reports.reports.filter((r) => !known.has(r));
        if (unknown.length) throw new HttpError(400, `Unknown report: ${unknown.join(", ")}`);
        if (!b.reports.attachPdf && !b.reports.attachCsv && b.reports.reports.some((r) => r !== "summary")) throw new HttpError(400, "Pick PDF, CSV or both for the attached reports");
        const [p] = await tx.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
        const settings = (p!.settings as any) ?? {};
        await tx.update(s.properties).set({ settings: { ...settings, admin: { ...(settings.admin ?? {}), reportEmail: b.reports } }, updatedAt: new Date() }).where(eq(s.properties.id, auth.propertyId));
      }
      const hide = (x: any) => x && { ...x, smtpPasswordEnc: undefined, updatedAt: undefined };
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: "settings.email_updated", subjectType: "property", subjectId: auth.propertyId,
        before: hide(before) ?? null, after: { ...hide(values), passwordChanged: b.smtpPassword !== undefined, ...(b.reports ? { reports: b.reports } : {}) }, ipAddress: req.ip,
      });
      return { ok: true };
    });
  });

  /** Sends the last closed day's report now, to check the settings work. */
  app.post("/settings/email/test", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { to } = z.object({ to: z.array(Email).max(20).optional() }).parse(req.body ?? {});
    const st = await emailSettingsOf(db, auth.propertyId);
    const cfg = smtpConfig(ctx, st);
    if (typeof cfg === "string") throw new HttpError(400, cfg);
    const recipients = to?.length ? to : st?.auditReportRecipients ?? [];
    if (!recipients.length) throw new HttpError(400, "Add an email address to send the test to");
    const day = addDays(await bdOf(auth.propertyId), -1);
    const msg = await buildReportEmail(db, auth.propertyId, day, recipients);
    msg.subject = `TEST · ${msg.subject}`;
    const [row] = await db.insert(s.outboundEmails).values({ propertyId: auth.propertyId, kind: "test", businessDate: null, recipients, subject: msg.subject, status: "sending", attempts: 1, lastAttemptAt: new Date(), requestedBy: auth.user.id }).returning();
    try {
      await ctx.mail.send(cfg, msg);
      await db.update(s.outboundEmails).set({ status: "sent", sentAt: new Date() }).where(eq(s.outboundEmails.id, row!.id));
      return { ok: true, to: recipients, businessDate: day };
    } catch (e) {
      const error = explainMailError(e, cfg);
      await db.update(s.outboundEmails).set({ status: "failed", lastError: error }).where(eq(s.outboundEmails.id, row!.id));
      throw new HttpError(502, error);
    }
  });

  // ---------------------------------------------------------------- The report
  app.get("/reports/night-audit", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    const q = z.object({ date: IsoDate.optional(), format: z.enum(["json", "html", "csv-manager", "csv-department"]).default("json") }).parse(req.query);
    const date = q.date ?? addDays(bd, -1);
    if (date >= bd) throw new HttpError(409, `${date} isn't closed yet. The night audit report is ready after Close day.`);
    const report = await buildAuditReport(db, auth.propertyId, date);
    if (q.format === "html") return reply.header("content-type", "text/html; charset=utf-8").send(renderAuditReportHtml(report));
    if (q.format.startsWith("csv")) {
      const f = auditReportCsvs(report)[q.format === "csv-manager" ? 0 : 1]!;
      return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${f.filename}"`).send(f.content);
    }
    return report;
  });

  /** Send (or send again) a closed day's report now. */
  app.post("/night-audit/:date/email", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const { date } = z.object({ date: IsoDate }).parse(req.params);
    if (date >= await bdOf(auth.propertyId)) throw new HttpError(409, `${date} isn't closed yet`);
    const row = await queueAuditReport(db, auth.propertyId, date, { requestedBy: auth.user.id, resend: true });
    const [r] = await deliverPending(ctx, { id: row!.id }) as { status: string; error: string | null }[];
    await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "night_audit.report_emailed", subjectType: "business_date", subjectId: date, after: { status: r?.status, error: r?.error ?? null }, ipAddress: req.ip });
    if (r?.status !== "sent") throw new HttpError(r?.status === "not_configured" ? 400 : 502, r?.error ?? "The email wasn't sent");
    const [sent] = await db.select().from(s.outboundEmails).where(and(eq(s.outboundEmails.id, row!.id)));
    return { ok: true, to: sent?.recipients ?? [] };
  });
};
