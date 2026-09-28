import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { can, requireAuth } from "../auth.js";
import { businessDate } from "./auth.js";
import { auditChecks, closeDay } from "../domain/nightAudit.js";
import { deliverPending, emailSettingsOf, queueAuditReport } from "../domain/reportMail.js";
import { archiveAuditReports } from "../domain/reportArchive.js";

export const nightAuditRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  const bdOf = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };

  app.get("/night-audit", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const audits = await db.select().from(s.nightAudits).where(eq(s.nightAudits.propertyId, auth.propertyId)).orderBy(desc(s.nightAudits.businessDate)).limit(14);
    const emails = await db.select().from(s.outboundEmails).where(and(eq(s.outboundEmails.propertyId, auth.propertyId), eq(s.outboundEmails.kind, "night_audit_report")))
      .orderBy(desc(s.outboundEmails.businessDate)).limit(30);
    const history = audits.map((a) => {
      const e = emails.find((x) => x.businessDate === a.businessDate);
      return { ...a, email: e ? { status: e.status, error: e.lastError, sentAt: e.sentAt, to: e.recipients, attempts: e.attempts } : null };
    });
    const mail = await emailSettingsOf(db, auth.propertyId);
    const [inHouse] = await db.select({ n: sql<number>`count(*)::int` }).from(s.reservations).where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.status, "checked_in")));
    return {
      businessDate: bd, checks: await auditChecks(db, auth.propertyId, bd), history, inHouse: inHouse?.n ?? 0,
      auto: { enabled: prop!.autoCloseEnabled, time: prop!.nightAuditTime, timezone: prop!.timezone, autoNoShow: prop!.autoNoShow },
      reportEmail: { enabled: !!mail?.auditReportEnabled, to: mail?.auditReportRecipients ?? [] },
    };
  });

  app.post("/night-audit/close-day", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    const r = await closeDay(db, auth.propertyId, bd, { userId: auth.user.id, system: null, ip: req.ip });
    // Keep the day's reports exactly as they were at close.
    try { await archiveAuditReports(db, auth.propertyId, bd, auth.user.id); } catch (e) { req.log.error(e, "report archive failed"); }
    // Email the report in the background, so the button answers straight away.
    const queued = await queueAuditReport(db, auth.propertyId, bd);
    if (queued) void deliverPending(ctx);
    return { ...r, reportEmail: queued ? "sending" : "off" };
  });
};
