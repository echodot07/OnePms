import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import { LOOKUP_LISTS, type Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { ratePlansWithPrices } from "../domain/stay.js";
import { queueRateChange, unlinkRatePlan } from "../domain/channels.js";

const PlanBody = z.object({
  code: z.string().trim().toUpperCase().min(1).max(20),
  name: z.string().trim().min(1).max(80),
  autoSelect: z.boolean(),
  minNights: z.number().int().min(1).max(365),
  maxNights: z.number().int().min(1).max(365).nullable(),
  priceUnit: z.enum(["night", "week", "month"]),
  sortOrder: z.number().int().min(0),
  isActive: z.boolean(),
  /** Follow another rate (e.g. Expedia Weekly follows WEEKLY) ± percent / amount. null = own prices. */
  parentRatePlanId: z.uuid().nullable(),
  derivedPercent: z.number().int().min(-90).max(500).nullable(),
  derivedAmountCents: z.number().int().min(-100_000).max(100_000).nullable(),
});

/** A linked rate must follow a rate with its own prices (one level), in the same hotel. */
async function checkParent(tx: Db, propertyId: string, id: string | null, parentId: string | null | undefined) {
  if (!parentId) return;
  if (parentId === id) throw new HttpError(400, "A rate can't follow itself");
  const [p] = await tx.select().from(s.ratePlans).where(and(eq(s.ratePlans.id, parentId), eq(s.ratePlans.propertyId, propertyId)));
  if (!p) throw new HttpError(400, "The rate it follows wasn't found");
  if (p.parentRatePlanId) throw new HttpError(400, `${p.code} itself follows another rate. Pick the original rate.`);
  if (id) {
    const [child] = await tx.select({ id: s.ratePlans.id }).from(s.ratePlans).where(eq(s.ratePlans.parentRatePlanId, id)).limit(1);
    if (child) throw new HttpError(400, "Other rates follow this one, so it must keep its own prices.");
  }
}

/** Two automatic tiers must not claim the same stay length. */
async function assertNoOverlap(tx: Db, propertyId: string) {
  const tiers = (await tx.select().from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, propertyId), eq(s.ratePlans.autoSelect, true), eq(s.ratePlans.isActive, true))))
    .sort((a, b) => a.minNights - b.minNights);
  for (let i = 1; i < tiers.length; i++) {
    const prev = tiers[i - 1]!, cur = tiers[i]!;
    if (prev.maxNights == null || prev.maxNights >= cur.minNights) {
      throw new HttpError(400, `${prev.code} (${prev.minNights}–${prev.maxNights ?? "∞"} nights) overlaps ${cur.code} (${cur.minNights}–${cur.maxNights ?? "∞"}). Adjust the night ranges.`);
    }
  }
}

export const rateRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  // ---------------------------------------------------------------- Rate codes
  app.get("/rate-plans", async (req) => {
    const auth = requireAuth(req);
    return ratePlansWithPrices(db, auth.propertyId);
  });

  app.post("/rate-plans", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const b = PlanBody.partial({ parentRatePlanId: true, derivedPercent: true, derivedAmountCents: true }).parse(req.body);
    return db.transaction(async (tx) => {
      await checkParent(tx, auth.propertyId, null, b.parentRatePlanId);
      const [row] = await tx.insert(s.ratePlans).values({ ...b, propertyId: auth.propertyId }).returning();
      if (row!.parentRatePlanId) await queueRateChange(tx, auth.propertyId, row!.id);
      await assertNoOverlap(tx, auth.propertyId);
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rate_plan.created", subjectType: "rate_plan", subjectId: row!.id, after: row, ipAddress: req.ip });
      return row;
    });
  });

  app.patch("/rate-plans/:id", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = PlanBody.partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.ratePlans).where(and(eq(s.ratePlans.id, id), eq(s.ratePlans.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Rate code not found");
      if (before.code === "BAR" && (b.isActive === false || (b.code && b.code !== "BAR"))) throw new HttpError(400, "BAR is the fallback rate and must stay active with code BAR.");
      if (before.code === "BAR" && b.parentRatePlanId) throw new HttpError(400, "BAR keeps its own prices.");
      if (b.parentRatePlanId !== undefined) await checkParent(tx, auth.propertyId, id, b.parentRatePlanId);
      // Switched to "own prices": keep today's prices as its own before cutting the link.
      if (b.parentRatePlanId === null && before.parentRatePlanId) await unlinkRatePlan(tx, auth.propertyId, before, auth.user.id);
      const [row] = await tx.update(s.ratePlans).set(b).where(eq(s.ratePlans.id, id)).returning();
      const linkChanged = b.parentRatePlanId !== undefined && b.parentRatePlanId !== before.parentRatePlanId
        || (b.derivedPercent !== undefined && b.derivedPercent !== before.derivedPercent) || (b.derivedAmountCents !== undefined && b.derivedAmountCents !== before.derivedAmountCents);
      if (linkChanged && row!.parentRatePlanId) await queueRateChange(tx, auth.propertyId, id);
      await assertNoOverlap(tx, auth.propertyId);
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rate_plan.updated", subjectType: "rate_plan", subjectId: id, before, after: row, ipAddress: req.ip });
      return row;
    });
  });

  /** Standard nightly price per room type. null removes the price. */
  app.put("/rate-plans/:id/prices", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { prices } = z.object({ prices: z.record(z.uuid(), z.number().int().min(0).max(10_000_00).nullable()) }).parse(req.body);
    return db.transaction(async (tx) => {
      const [plan] = await tx.select().from(s.ratePlans).where(and(eq(s.ratePlans.id, id), eq(s.ratePlans.propertyId, auth.propertyId)));
      if (!plan) throw new HttpError(404, "Rate code not found");
      // Typing prices on a linked (OTA) rate cuts the link: from now on it has its own prices.
      const unlinkedFrom = await unlinkRatePlan(tx, auth.propertyId, plan, auth.user.id);
      if (unlinkedFrom) await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rate_plan.unlinked", subjectType: "rate_plan", subjectId: id, before: { follows: unlinkedFrom }, after: { follows: null }, ipAddress: req.ip });
      const types = await tx.select({ id: s.roomTypes.id }).from(s.roomTypes).where(eq(s.roomTypes.propertyId, auth.propertyId));
      const before = await tx.select().from(s.ratePlanPrices).where(eq(s.ratePlanPrices.ratePlanId, id));
      for (const [roomTypeId, cents] of Object.entries(prices)) {
        if (!types.some((t) => t.id === roomTypeId)) throw new HttpError(400, "Unknown room type");
        if (cents == null) {
          await tx.delete(s.ratePlanPrices).where(and(eq(s.ratePlanPrices.ratePlanId, id), eq(s.ratePlanPrices.roomTypeId, roomTypeId)));
        } else {
          await tx.insert(s.ratePlanPrices).values({ ratePlanId: id, roomTypeId, nightlyCents: cents, updatedBy: auth.user.id })
            .onConflictDoUpdate({ target: [s.ratePlanPrices.ratePlanId, s.ratePlanPrices.roomTypeId], set: { nightlyCents: cents, updatedBy: auth.user.id, updatedAt: new Date() } });
        }
      }
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rate_plan.prices_changed", subjectType: "rate_plan", subjectId: id,
        before: Object.fromEntries(before.map((p) => [p.roomTypeId, p.nightlyCents])), after: prices, ipAddress: req.ip,
      });
      // Tell the CRS / OTAs: this rate and every rate that follows it.
      await queueRateChange(tx, auth.propertyId, id);
      return { ok: true, unlinkedFrom };
    });
  });

  // ---------------------------------------------------------------- Pick-lists
  app.get("/lookups", async (req) => {
    const auth = requireAuth(req);
    const rows = await db.select().from(s.lookupValues).where(eq(s.lookupValues.propertyId, auth.propertyId))
      .orderBy(asc(s.lookupValues.list), asc(s.lookupValues.sortOrder), asc(s.lookupValues.label));
    return { lists: LOOKUP_LISTS, values: rows };
  });

  app.post("/lookups", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      list: z.enum(Object.keys(LOOKUP_LISTS) as [string, ...string[]]),
      code: z.string().trim().min(1).max(20), label: z.string().trim().min(1).max(80),
    }).parse(req.body);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.lookupValues).values({ ...b, propertyId: auth.propertyId, sortOrder: 99 }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "lookup.created", subjectType: "lookup", subjectId: row!.id, after: row, ipAddress: req.ip });
      return row;
    });
  });

  /** Codes can't change (old reservations use them); label, order and active can. */
  app.patch("/lookups/:id", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({ label: z.string().trim().min(1).max(80), sortOrder: z.number().int().min(0), isActive: z.boolean() }).partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.lookupValues).where(and(eq(s.lookupValues.id, id), eq(s.lookupValues.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Not found");
      const [row] = await tx.update(s.lookupValues).set(b).where(eq(s.lookupValues.id, id)).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "lookup.updated", subjectType: "lookup", subjectId: id, before, after: row, ipAddress: req.ip });
      return row;
    });
  });
};
