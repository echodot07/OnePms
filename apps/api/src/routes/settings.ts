import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, isNull, lt, or, gte } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM (24-hour)");
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Percent = z.number().min(0).max(100);

const PropertyPatch = z.object({
  name: z.string().trim().min(1),
  timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } }, "unknown timezone"),
  addressLine1: z.string().trim().nullable(),
  city: z.string().trim().nullable(),
  region: z.string().trim().nullable(),
  postalCode: z.string().trim().nullable(),
  checkInTime: Time,
  checkOutTime: Time,
  nightAuditTime: Time,
  overbookingEnabled: z.boolean(),
  mfaRequired: z.boolean(),
  /** Sign staff out after this many minutes without activity (0 = off; the 12-hour limit always applies). */
  idleSignOutMinutes: z.number().int().refine((n) => n === 0 || (n >= 5 && n <= 720), "Pick 0 (off) or 5 to 720 minutes"),
  stayoverServiceDays: z.number().int().min(1).max(30),
  autoCloseEnabled: z.boolean(),
  autoNoShow: z.boolean(),
  defaultOverbookLimit: z.number().int().min(0).max(20),
  securityDepositCents: z.number().int().min(0).max(1_000_000),
  depositReturnPolicy: z.enum(["after_checkout", "after_inspection", "manual"]),
  shrHotelCode: z.string().trim().nullable(),
}).partial().strict();

const dayBefore = (d: string) => {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
};

export const settingsRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  // ---------------------------------------------------------------- Hotel settings
  app.get("/property", async (req) => {
    const auth = requireAuth(req);
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return p;
  });

  app.patch("/property", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const patch = PropertyPatch.parse(req.body);
    if (patch.overbookingEnabled === false) patch.defaultOverbookLimit = 0;
    if (patch.mfaRequired && !auth.user.mfaEnabled) throw new HttpError(400, "Set up your own two-factor sign-in first (Settings → My account), so you can't get locked out.");
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
      const [after] = await tx.update(s.properties).set({ ...patch, updatedAt: new Date() }).where(eq(s.properties.id, auth.propertyId)).returning();
      const changed = Object.fromEntries(Object.keys(patch).map((k) => [k, (before as any)[k]]));
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: "settings.property_updated",
        subjectType: "property", subjectId: auth.propertyId, before: changed, after: patch, ipAddress: req.ip,
      });
      return after;
    });
  });

  // ---------------------------------------------------------------- Taxes (versioned)
  app.get("/tax-rules", async (req) => {
    const auth = requireAuth(req);
    return db.select().from(s.taxRules).where(eq(s.taxRules.propertyId, auth.propertyId))
      .orderBy(asc(s.taxRules.sortOrder), asc(s.taxRules.code), desc(s.taxRules.effectiveFrom));
  });

  const TaxBody = z.object({
    name: z.string().trim().min(1),
    ratePercent: Percent,
    effectiveFrom: IsoDate,
    exemptAfterNights: z.number().int().min(1).max(365).nullable(),
    exemptionRetroactive: z.boolean(),
  });

  /** Add a brand-new tax code. */
  app.post("/tax-rules", { preHandler: can("settings.tax") }, async (req) => {
    const auth = requireAuth(req);
    const body = TaxBody.extend({ code: z.string().trim().min(1).max(20) }).parse(req.body);
    return db.transaction(async (tx) => {
      const exists = await tx.select({ id: s.taxRules.id }).from(s.taxRules)
        .where(and(eq(s.taxRules.propertyId, auth.propertyId), eq(s.taxRules.code, body.code)));
      if (exists.length) throw new HttpError(409, `Tax code ${body.code} already exists. Add a new version instead.`);
      const [row] = await tx.insert(s.taxRules).values({
        propertyId: auth.propertyId, code: body.code, name: body.name, ratePercent: body.ratePercent.toFixed(4),
        effectiveFrom: body.effectiveFrom, effectiveTo: "2100-12-31", exemptAfterNights: body.exemptAfterNights,
        exemptionRetroactive: body.exemptionRetroactive, appliesTo: "room", createdBy: auth.user.id, sortOrder: 99,
      }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "tax.created", subjectType: "tax_rule", subjectId: row!.id, after: row, ipAddress: req.ip });
      return row;
    });
  });

  /**
   * Change a tax from a date forward. The current version ends the day
   * before; stays before that date keep the old rate. History is never lost.
   */
  app.post("/tax-rules/:code/versions", { preHandler: can("settings.tax") }, async (req) => {
    const auth = requireAuth(req);
    const { code } = z.object({ code: z.string() }).parse(req.params);
    const body = TaxBody.extend({ endTax: z.boolean().optional() }).parse(req.body);
    return db.transaction(async (tx) => {
      const [current] = await tx.select().from(s.taxRules).where(and(
        eq(s.taxRules.propertyId, auth.propertyId), eq(s.taxRules.code, code),
        lt(s.taxRules.effectiveFrom, body.effectiveFrom),
        or(isNull(s.taxRules.effectiveTo), gte(s.taxRules.effectiveTo, body.effectiveFrom)),
      )).orderBy(desc(s.taxRules.effectiveFrom)).limit(1);
      if (!current) throw new HttpError(400, "No active version before that date. The start date must be after the current version's start.");
      const later = await tx.select({ id: s.taxRules.id }).from(s.taxRules).where(and(
        eq(s.taxRules.propertyId, auth.propertyId), eq(s.taxRules.code, code), gte(s.taxRules.effectiveFrom, body.effectiveFrom),
      ));
      if (later.length) throw new HttpError(409, "A version already starts on or after that date.");

      await tx.update(s.taxRules).set({ effectiveTo: dayBefore(body.effectiveFrom) }).where(eq(s.taxRules.id, current.id));
      let row = null;
      if (!body.endTax) {
        [row] = await tx.insert(s.taxRules).values({
          propertyId: auth.propertyId, code, name: body.name, ratePercent: body.ratePercent.toFixed(4),
          flatAmountCents: current.flatAmountCents, appliesTo: current.appliesTo, postingMode: current.postingMode,
          sortOrder: current.sortOrder, effectiveFrom: body.effectiveFrom, effectiveTo: current.effectiveTo,
          exemptAfterNights: body.exemptAfterNights, exemptionRetroactive: body.exemptionRetroactive, createdBy: auth.user.id,
        }).returning();
      }
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: body.endTax ? "tax.ended" : "tax.new_version",
        subjectType: "tax_rule", subjectId: code, before: current, after: row ?? { effectiveTo: dayBefore(body.effectiveFrom) }, ipAddress: req.ip,
      });
      return row ?? { ended: true };
    });
  });

  // ---------------------------------------------------------------- Change history
  app.get("/audit-log", { preHandler: can("audit_log.view") }, async (req) => {
    const auth = requireAuth(req);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return db.select({
      seq: s.auditLog.seq, action: s.auditLog.action, subjectType: s.auditLog.subjectType, subjectId: s.auditLog.subjectId,
      before: s.auditLog.before, after: s.auditLog.after, createdAt: s.auditLog.createdAt, ipAddress: s.auditLog.ipAddress,
      actor: s.users.displayName,
    }).from(s.auditLog).leftJoin(s.users, eq(s.users.id, s.auditLog.actorUserId))
      .where(or(eq(s.auditLog.propertyId, auth.propertyId), isNull(s.auditLog.propertyId)))
      .orderBy(desc(s.auditLog.seq)).limit(limit);
  });
};
