/**
 * Close day, step one: checks arrivals and departures are resolved, then
 * moves the business date forward. Room and tax posting is added with folios.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays } from "../domain/dates.js";

export const nightAuditRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  /** Pass the transaction when closing, so the checks see exactly what gets committed. */
  const checks = async (q: Db, propertyId: string, bd: string) => {
    const guest = sql<string>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`;
    const arrivals = await q.select({ id: s.reservations.id, confirmationNumber: s.reservations.confirmationNumber, guestName: guest })
      .from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "confirmed"), lte(s.reservations.arrivalDate, bd)));
    const departures = await q.select({ id: s.reservations.id, confirmationNumber: s.reservations.confirmationNumber, guestName: guest })
      .from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "checked_in"), lte(s.reservations.departureDate, bd)));
    return [
      { key: "arrivals", label: "Every arrival is checked in, cancelled or a no-show", ok: arrivals.length === 0, items: arrivals },
      { key: "departures", label: "Every departure is checked out or extended", ok: departures.length === 0, items: departures },
    ];
  };

  app.get("/night-audit", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, p!.tz);
    const history = await db.select().from(s.nightAudits).where(eq(s.nightAudits.propertyId, auth.propertyId)).orderBy(desc(s.nightAudits.businessDate)).limit(14);
    return { businessDate: bd, checks: await checks(db, auth.propertyId, bd), history };
  });

  app.post("/night-audit/close-day", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, p!.tz);
    return db.transaction(async (tx) => {
      // Lock the business date so two people can't close the same day.
      const [row] = await tx.select().from(s.businessDates).where(eq(s.businessDates.propertyId, auth.propertyId)).for("update");
      if (!row || row.currentDate !== bd) throw new HttpError(409, "The business date just changed. Refresh and try again.");
      const result = await checks(tx, auth.propertyId, bd);
      const blocked = result.filter((c) => !c.ok);
      if (blocked.length) throw new HttpError(409, `Can't close ${bd}: ${blocked.map((c) => c.label.toLowerCase()).join("; ")}.`);

      const [inHouse] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.reservations)
        .where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.status, "checked_in")));
      const next = addDays(bd, 1);
      await tx.insert(s.nightAudits).values({
        propertyId: auth.propertyId, businessDate: bd, status: "completed", mode: "manual", startedBy: auth.user.id,
        startedAt: new Date(), completedAt: new Date(), summary: { inHouse: inHouse?.n ?? 0, postings: "not yet (folios pending)" },
      });
      await tx.update(s.businessDates).set({ currentDate: next, updatedAt: new Date() }).where(eq(s.businessDates.propertyId, auth.propertyId));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "night_audit.day_closed", subjectType: "business_date", subjectId: bd, after: { closed: bd, newBusinessDate: next }, ipAddress: req.ip });
      return { closed: bd, businessDate: next };
    });
  });
};
