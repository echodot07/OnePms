/**
 * Hotel side of the OnePMS subscription: what the hotel owes, how to pay
 * (cash, Cash App, Venmo, Zelle) and "I paid" reports that the Super Admin
 * confirms. Only people who can change hotel settings see or report it.
 */
import type { FastifyPluginAsync } from "fastify";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { can, requireAuth } from "../auth.js";
import { PAY_METHODS, billingSettings, billingState, howToPay, reportPayment } from "../domain/billing.js";

export const billingRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const orgOf = async (propertyId: string) => {
    const [row] = await db.select({ org: s.organizations, tz: s.properties.timezone }).from(s.properties)
      .innerJoin(s.organizations, eq(s.organizations.id, s.properties.organizationId)).where(eq(s.properties.id, propertyId));
    return row!;
  };

  app.get("/billing", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { org, tz } = await orgOf(auth.propertyId);
    const b = await billingSettings(db);
    const payments = await db.select({
      id: s.platformPayments.id, amountCents: s.platformPayments.amountCents, method: s.platformPayments.method, months: s.platformPayments.months,
      reference: s.platformPayments.reference, note: s.platformPayments.note, status: s.platformPayments.status, periodFrom: s.platformPayments.periodFrom,
      periodTo: s.platformPayments.periodTo, rejectReason: s.platformPayments.rejectReason, createdAt: s.platformPayments.createdAt, confirmedAt: s.platformPayments.confirmedAt,
    }).from(s.platformPayments).where(eq(s.platformPayments.organizationId, org.id)).orderBy(desc(s.platformPayments.createdAt)).limit(50);
    return { hotel: org.name, ...billingState(org, tz, b.reminderDays), howToPay: howToPay(b), payments };
  });

  /** Short status for the reminder banner (anyone who can change hotel settings). */
  app.get("/billing/status", async (req) => {
    const auth = requireAuth(req);
    if (!auth.permissions.has("settings.property")) return { show: false };
    const { org, tz } = await orgOf(auth.propertyId);
    const b = await billingSettings(db);
    const st = billingState(org, tz, b.reminderDays);
    return { show: st.level === "soon" || st.level === "expired", ...st };
  });

  app.post("/billing/payments", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      amountCents: z.number().int().min(1).max(10_000_000),
      method: z.enum(PAY_METHODS),
      months: z.number().int().min(1).max(12),
      reference: z.string().trim().max(120).nullable().default(null),
      note: z.string().trim().max(500).nullable().default(null),
    }).parse(req.body);
    const { org } = await orgOf(auth.propertyId);
    const row = await reportPayment(db, org.id, { ...b, reference: b.reference || null, note: b.note || null },
      { userId: auth.user.id, email: auth.user.email, ip: req.ip }, { mailer: ctx.platformMailer, log: req.log });
    return { ok: true, id: row.id, status: row.status };
  });
};
