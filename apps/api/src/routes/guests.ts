import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";

const GuestPatch = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  email: z.string().trim().toLowerCase().pipe(z.email()).nullable(),
  phone: z.string().trim().max(30).nullable(),
  companyName: z.string().trim().nullable(),
  notes: z.string().trim().max(2000).nullable(),
  isDoNotRent: z.boolean(),
  doNotRentReason: z.string().trim().max(500).nullable(),
}).partial().strict();

export const guestRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.get("/guests", { preHandler: can("guest.view") }, async (req) => {
    const auth = requireAuth(req);
    const { q } = z.object({ q: z.string().trim().default("") }).parse(req.query);
    const like = `%${q}%`;
    return db.select({
      id: s.guests.id, firstName: s.guests.firstName, lastName: s.guests.lastName, email: s.guests.email, phone: s.guests.phone,
      isDoNotRent: s.guests.isDoNotRent,
      stays: sql<number>`(select count(*)::int from reservations r where r.primary_guest_id = ${s.guests.id} and r.status in ('checked_in','checked_out'))`,
    }).from(s.guests).where(and(
      eq(s.guests.propertyId, auth.propertyId),
      q ? or(ilike(s.guests.firstName, like), ilike(s.guests.lastName, like), ilike(sql`${s.guests.firstName} || ' ' || ${s.guests.lastName}`, like), ilike(s.guests.email, like), ilike(s.guests.phone, like)) : sql`true`,
    )).orderBy(desc(s.guests.updatedAt)).limit(q ? 20 : 100);
  });

  app.patch("/guests/:id", { preHandler: can("guest.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = GuestPatch.parse(req.body);
    if ((body.isDoNotRent !== undefined || body.doNotRentReason !== undefined) && !auth.permissions.has("guest.do_not_rent")) {
      throw new HttpError(403, "You can't change the do-not-rent flag");
    }
    if (body.isDoNotRent && !body.doNotRentReason) throw new HttpError(400, "Give a reason for do-not-rent");
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Guest not found");
      const [row] = await tx.update(s.guests).set({ ...body, updatedAt: new Date() }).where(eq(s.guests.id, id)).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "guest.updated", subjectType: "guest", subjectId: id, before, after: row, ipAddress: req.ip });
      return row;
    });
  });
};
