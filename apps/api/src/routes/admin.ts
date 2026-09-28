/**
 * Administration screens that aren't covered elsewhere: option sections
 * (defaults, credit cards, shift close, taxes, fiscal calendar, exchange
 * rates), department (transaction) codes, and the CRS message log.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { ADMIN_SECTIONS, ADMIN_SECTION_KEYS, adminFromProperty, type AdminSection } from "../domain/adminSettings.js";
import { crsStatus } from "../domain/channels.js";

const CATEGORIES = ["room", "tax", "fee", "incidental", "payment", "deposit"] as const;

export const adminRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  // ---------------------------------------------------------------- Option sections
  app.get("/admin-settings", async (req) => {
    const auth = requireAuth(req);
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return Object.fromEntries(ADMIN_SECTION_KEYS.map((k) => [k, { label: ADMIN_SECTIONS[k].label, usedBy: ADMIN_SECTIONS[k].usedBy, values: adminFromProperty(p!, k) }]));
  });

  app.put("/admin-settings/:section", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { section } = z.object({ section: z.enum(ADMIN_SECTION_KEYS as [AdminSection, ...AdminSection[]]) }).parse(req.params);
    const values = ADMIN_SECTIONS[section].schema.parse(req.body);
    return db.transaction(async (tx) => {
      const [p] = await tx.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
      const before = adminFromProperty(p!, section);
      const settings = (p!.settings as any) ?? {};
      const next = { ...settings, admin: { ...(settings.admin ?? {}), [section]: values } };
      await tx.update(s.properties).set({ settings: next, updatedAt: new Date() }).where(eq(s.properties.id, auth.propertyId));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: `settings.${section}_updated`, subjectType: "property", subjectId: auth.propertyId, before, after: values, ipAddress: req.ip });
      return values;
    });
  });

  // ---------------------------------------------------------------- Department (transaction) codes
  app.get("/transaction-codes", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const accounts = await db.select().from(s.glAccounts).where(eq(s.glAccounts.propertyId, auth.propertyId)).orderBy(asc(s.glAccounts.code));
    const codes = await db.select().from(s.transactionCodes).where(eq(s.transactionCodes.propertyId, auth.propertyId)).orderBy(asc(s.transactionCodes.category), asc(s.transactionCodes.code));
    return { accounts, codes, categories: CATEGORIES };
  });

  const CodeBody = z.object({
    name: z.string().trim().min(1).max(60), category: z.enum(CATEGORIES), userPostable: z.boolean(),
    defaultAmountCents: z.number().int().min(0).max(1_000_000).nullable(), isActive: z.boolean(),
    debitAccountId: z.uuid(), creditAccountId: z.uuid(),
  });

  app.post("/transaction-codes", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const b = CodeBody.extend({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{1,20}$/, "letters, numbers and -") }).parse(req.body);
    // Codes that post money automatically (room, tax, payments) are system codes; new ones are charges.
    if (!["fee", "incidental"].includes(b.category)) throw new HttpError(400, "New codes can only be fees or incidentals. Room, tax and payment codes are built in.");
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.transactionCodes).values({ ...b, propertyId: auth.propertyId }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "transaction_code.created", subjectType: "transaction_code", subjectId: row!.id, after: row, ipAddress: req.ip });
      return row;
    });
  });

  app.patch("/transaction-codes/:id", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = CodeBody.partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.transactionCodes).where(and(eq(s.transactionCodes.id, id), eq(s.transactionCodes.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Code not found");
      // Built-in codes keep their category and accounts so posting and the journal stay correct.
      if (!["fee", "incidental"].includes(before.category) && (b.category || b.debitAccountId || b.creditAccountId || b.isActive === false)) {
        throw new HttpError(400, `${before.code} is a built-in ${before.category} code. Only its name can change.`);
      }
      const [row] = await tx.update(s.transactionCodes).set(b).where(eq(s.transactionCodes.id, id)).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "transaction_code.updated", subjectType: "transaction_code", subjectId: id, before, after: row, ipAddress: req.ip });
      return row;
    });
  });

  // ---------------------------------------------------------------- CRS status (top bar light)
  app.get("/crs/status", async (req) => {
    const auth = requireAuth(req);
    return crsStatus(db, auth.propertyId);
  });

  // ---------------------------------------------------------------- CRS message log (SHR)
  app.get("/crs/messages", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ status: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    const rows = await db.select().from(s.crsMessages)
      .where(and(eq(s.crsMessages.propertyId, auth.propertyId), q.status ? eq(s.crsMessages.status, q.status as any) : undefined))
      .orderBy(desc(s.crsMessages.createdAt)).limit(q.limit);
    return {
      connected: false,
      note: "SHR Windsurfer is not connected. Messages appear here once SHR provides the interface specification, sandbox and credentials.",
      messages: rows.map(({ payload: _p, ...r }) => r),
    };
  });
};
