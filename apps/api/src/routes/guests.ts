import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, getTableColumns, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";

const str = (max = 200) => z.string().trim().max(max).transform((v) => v || null).nullable();

const GuestFields = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  email: z.string().trim().toLowerCase().transform((v) => v || null).pipe(z.email().nullable()),
  phone: str(30), phoneType: str(20),
  address: str(300), city: str(100), region: str(50), postalCode: str(20), country: str(2),
  idType: str(20),
  /** Only the last 4 characters are kept. */
  idNumber: str(40),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  companyName: str(), vipCode: str(20), notes: str(4000),
  emailOptOut: z.boolean(), optOutReason: str(20), communicationOptIn: z.boolean(), doNotShare: z.boolean(), isPrivate: z.boolean(),
  isDoNotRent: z.boolean(), doNotRentReason: str(500),
}).partial();

const last4 = (v: string | null | undefined) => (v ? v.replace(/[^0-9A-Za-z]/g, "").slice(-4) || null : null);

function toColumns(b: z.infer<typeof GuestFields>) {
  const { idNumber, ...rest } = b;
  const out: Partial<typeof s.guests.$inferInsert> = {};
  for (const [k, v] of Object.entries(rest)) if (v !== undefined) (out as any)[k] = v;
  if (idNumber !== undefined) out.idLast4 = last4(idNumber);
  return out;
}

export const guestRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  const stays = sql<number>`(select count(*)::int from reservations r where r.primary_guest_id = ${s.guests.id} and r.status in ('checked_in','checked_out'))`;
  const lastStay = sql<string | null>`(select max(r.departure_date)::text from reservations r where r.primary_guest_id = ${s.guests.id} and r.status in ('checked_in','checked_out'))`;
  const inHouse = sql<boolean>`exists (select 1 from reservations r where r.primary_guest_id = ${s.guests.id} and r.status = 'checked_in')`;

  app.get("/guests", { preHandler: can("guest.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ q: z.string().trim().default(""), filter: z.enum(["recent", "in_house", "do_not_rent", "vip"]).default("recent") }).parse(req.query);
    const like = `%${q.q}%`;
    const filter = {
      recent: sql`true`,
      in_house: inHouse,
      do_not_rent: eq(s.guests.isDoNotRent, true),
      vip: sql`${s.guests.vipCode} is not null`,
    }[q.filter];
    return db.select({ ...getTableColumns(s.guests), stays, lastStay, inHouse })
      .from(s.guests).where(and(
        eq(s.guests.propertyId, auth.propertyId), filter,
        q.q ? or(ilike(s.guests.firstName, like), ilike(s.guests.lastName, like), ilike(sql`${s.guests.firstName} || ' ' || ${s.guests.lastName}`, like),
          ilike(s.guests.email, like), ilike(s.guests.phone, like), ilike(s.guests.companyName, like)) : sql`true`,
      )).orderBy(desc(s.guests.updatedAt)).limit(q.q ? 50 : 200);
  });

  /** Profile with every stay and money totals. */
  app.get("/guests/:id", { preHandler: can("guest.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [guest] = await db.select({ ...getTableColumns(s.guests), stays, inHouse }).from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
    if (!guest) throw new HttpError(404, "Guest not found");
    const reservations = await db.select({
      id: s.reservations.id, confirmationNumber: s.reservations.confirmationNumber, status: s.reservations.status,
      arrivalDate: s.reservations.arrivalDate, departureDate: s.reservations.departureDate, channel: s.reservations.channel,
      role: s.reservationOccupants.role,
      room: sql<string | null>`(select rm.number from reservation_rooms rr join rooms rm on rm.id = rr.room_id where rr.reservation_id = ${s.reservations.id} order by rr.created_at desc limit 1)`,
      chargesCents: sql<number>`coalesce((select sum(e.amount_cents) from folio_entries e join folios f on f.id = e.folio_id where f.reservation_id = ${s.reservations.id} and e.amount_cents > 0), 0)::bigint`,
      balanceCents: sql<number>`coalesce((select sum(e.amount_cents) from folio_entries e join folios f on f.id = e.folio_id where f.reservation_id = ${s.reservations.id}), 0)::bigint`,
    }).from(s.reservationOccupants)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationOccupants.reservationId))
      .where(eq(s.reservationOccupants.guestId, id))
      .orderBy(desc(s.reservations.arrivalDate));
    const done = reservations.filter((r) => r.status === "checked_out" || r.status === "checked_in");
    const totals = {
      stays: done.length,
      nights: done.reduce((a, r) => a + Math.round((Date.parse(r.departureDate) - Date.parse(r.arrivalDate)) / 86400000), 0),
      spentCents: reservations.reduce((a, r) => a + Number(r.chargesCents), 0),
      openBalanceCents: reservations.reduce((a, r) => a + Number(r.balanceCents), 0),
      noShows: reservations.filter((r) => r.status === "no_show").length,
      cancellations: reservations.filter((r) => r.status === "cancelled").length,
    };
    return { guest, reservations: reservations.map((r) => ({ ...r, chargesCents: Number(r.chargesCents), balanceCents: Number(r.balanceCents) })), totals };
  });

  app.post("/guests", { preHandler: can("guest.edit") }, async (req) => {
    const auth = requireAuth(req);
    const b = GuestFields.required({ firstName: true, lastName: true }).parse(req.body);
    if ((b.isDoNotRent || b.doNotRentReason) && !auth.permissions.has("guest.do_not_rent")) throw new HttpError(403, "You can't set do-not-rent");
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.guests).values({ propertyId: auth.propertyId, ...toColumns(b), firstName: b.firstName, lastName: b.lastName }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "guest.created", subjectType: "guest", subjectId: row!.id, after: { name: `${b.firstName} ${b.lastName}` }, ipAddress: req.ip });
      return row;
    });
  });

  app.patch("/guests/:id", { preHandler: can("guest.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = GuestFields.strict().parse(req.body);
    if ((body.isDoNotRent !== undefined || body.doNotRentReason !== undefined) && !auth.permissions.has("guest.do_not_rent")) {
      throw new HttpError(403, "You can't change the do-not-rent flag");
    }
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Guest not found");
      const values = toColumns(body);
      if ((values.isDoNotRent ?? before.isDoNotRent) && !(values.doNotRentReason ?? before.doNotRentReason)) throw new HttpError(400, "Give a reason for do-not-rent");
      if (values.isDoNotRent === false) values.doNotRentReason = null;
      const [row] = await tx.update(s.guests).set({ ...values, updatedAt: new Date() }).where(eq(s.guests.id, id)).returning();
      const changed = Object.keys(values).filter((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((row as any)[k]));
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: changed.includes("isDoNotRent") ? "guest.do_not_rent_changed" : "guest.updated",
        subjectType: "guest", subjectId: id,
        before: Object.fromEntries(changed.map((k) => [k, (before as any)[k]])), after: Object.fromEntries(changed.map((k) => [k, (row as any)[k]])), ipAddress: req.ip,
      });
      return row;
    });
  });
};
