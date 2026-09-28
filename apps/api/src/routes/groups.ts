/**
 * Groups (room blocks) and company accounts.
 * - A group holds rooms per room type per night; held rooms leave general
 *   sale until booked into the group or released at the cutoff date.
 * - Rooming list: add many named guests to a group at once.
 * - Company accounts: contacts, negotiated rate, direct-bill status, and their stays.
 * Viewing needs reservation.view; changing needs reservation.modify.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { nightsBetween } from "../domain/dates.js";
import { groupHolds, pickup, queueGroupInventory, type Allotment } from "../domain/groups.js";
import { createReservation } from "./reservations.js";

const Id = z.object({ id: z.uuid() });
const IsoDate = z.iso.date();
const optStr = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => v || null);

const GroupBody = z.object({
  name: z.string().trim().min(2).max(100),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,12}$/, "Code: 2–12 letters or numbers"),
  companyAccountId: z.uuid().nullable().optional(),
  ratePlanId: z.uuid().nullable().optional(),
  /** First night. */
  startDate: IsoDate,
  /** Departure (the morning after the last night). */
  endDate: IsoDate,
  cutoffDate: IsoDate.nullable().optional(),
  status: z.enum(["tentative", "definite", "cancelled"]).default("definite"),
  contactName: optStr(100), contactEmail: optStr(200), contactPhone: optStr(40), notes: optStr(2000),
  /** roomTypeId → night → rooms held. */
  allotment: z.record(z.string(), z.record(z.string(), z.number().int().min(0).max(500))).default({}),
});

const CompanyBody = z.object({
  name: z.string().trim().min(2).max(120),
  code: optStr(20),
  contactName: optStr(100), billingEmail: optStr(200), phone: optStr(40), address: optStr(300),
  ratePlanId: z.uuid().nullable().optional(),
  creditLimitCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  directBillStatus: z.enum(["none", "approved", "suspended"]).default("none"),
  taxExemptId: optStr(60), notes: optStr(2000),
  isActive: z.boolean().default(true),
});

export const groupRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const today = async (auth: AuthContext) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return businessDate(ctx, auth.propertyId, p!.tz);
  };
  const audit = (tx: Db, auth: AuthContext, ip: string, action: string, type: string, id: string, before: unknown, after: unknown) =>
    writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: type, subjectId: id, before, after, ipAddress: ip });

  const checkRefs = async (propertyId: string, b: { companyAccountId?: string | null | undefined; ratePlanId?: string | null | undefined }) => {
    if (b.companyAccountId) {
      const [c] = await db.select({ id: s.companyAccounts.id }).from(s.companyAccounts).where(and(eq(s.companyAccounts.id, b.companyAccountId), eq(s.companyAccounts.propertyId, propertyId)));
      if (!c) throw new HttpError(400, "Unknown company account");
    }
    if (b.ratePlanId) {
      const [r] = await db.select({ id: s.ratePlans.id }).from(s.ratePlans).where(and(eq(s.ratePlans.id, b.ratePlanId), eq(s.ratePlans.propertyId, propertyId)));
      if (!r) throw new HttpError(400, "Unknown rate code");
    }
  };

  /** Keeps only real room types and nights inside the group's dates; drops zeros. */
  const cleanAllotment = async (propertyId: string, a: Allotment, start: string, end: string) => {
    const types = new Set((await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(eq(s.roomTypes.propertyId, propertyId))).map((t) => t.id));
    const nights = new Set(nightsBetween(start, end));
    const out: Allotment = {};
    for (const [typeId, perNight] of Object.entries(a)) {
      if (!types.has(typeId)) throw new HttpError(400, "Unknown room type in the rooms held");
      for (const [night, n] of Object.entries(perNight)) {
        if (!nights.has(night)) continue;
        if (n > 0) (out[typeId] ??= {})[night] = n;
      }
    }
    return out;
  };

  /**
   * Holding more rooms than are free is refused: for every type/night where
   * this group would hold more than it does now, rooms − sold − out of order
   * + overbooking − other groups' holds must cover it.
   */
  const checkCapacity = async (tx: Db, propertyId: string, groupId: string | null, next: Allotment, prev: Allotment) => {
    const [prop] = await tx.select({ on: s.properties.overbookingEnabled, limit: s.properties.defaultOverbookLimit }).from(s.properties).where(eq(s.properties.id, propertyId));
    const limit = prop?.on ? prop.limit : 0;
    const picked = groupId ? (await pickup(tx, [groupId])).get(groupId) : undefined;
    const allNights = [...new Set(Object.values(next).flatMap((m) => Object.keys(m)))];
    if (!allNights.length) return;
    const holds = await groupHolds(tx, propertyId, allNights);
    const types = await tx.select({ id: s.roomTypes.id, code: s.roomTypes.code, physical: sql<number>`(select count(*)::int from rooms r where r.room_type_id = "room_types"."id" and r.is_active)` }).from(s.roomTypes).where(eq(s.roomTypes.propertyId, propertyId));
    const inv = await tx.select().from(s.roomTypeInventory).where(and(eq(s.roomTypeInventory.propertyId, propertyId), inArray(s.roomTypeInventory.stayDate, allNights)));
    for (const [typeId, perNight] of Object.entries(next)) {
      const t = types.find((x) => x.id === typeId)!;
      for (const [night, n] of Object.entries(perNight)) {
        const own = picked?.get(`${typeId}|${night}`) ?? 0;
        const want = Math.max(0, n - own), had = Math.max(0, (prev[typeId]?.[night] ?? 0) - own);
        if (want <= had) continue;
        const row = inv.find((r) => r.roomTypeId === typeId && r.stayDate === night);
        const others = holds.held(typeId, night) - (groupId ? holds.remaining(groupId, typeId, night) : 0);
        const free = t.physical - (row?.sold ?? 0) - (row?.outOfOrder ?? 0) + limit - others;
        if (want > free) throw new HttpError(409, `Only ${Math.max(0, free) + own} ${t.code} room${free + own === 1 ? "" : "s"} can be held on ${night} (${Math.max(0, free)} free${own ? `, ${own} already booked in this group` : ""}).`);
      }
    }
  };

  const groupOr404 = async (propertyId: string, id: string) => {
    const [g] = await db.select().from(s.groupBlocks).where(and(eq(s.groupBlocks.id, id), eq(s.groupBlocks.propertyId, propertyId)));
    if (!g) throw new HttpError(404, "Group not found");
    return g;
  };

  // ================================================================ Groups
  app.get("/groups", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { show } = z.object({ show: z.enum(["upcoming", "past", "all"]).default("upcoming") }).parse(req.query);
    const bd = await today(auth);
    const rows = await db.select({ g: s.groupBlocks, company: s.companyAccounts.name, rateCode: s.ratePlans.code }).from(s.groupBlocks)
      .leftJoin(s.companyAccounts, eq(s.companyAccounts.id, s.groupBlocks.companyAccountId)).leftJoin(s.ratePlans, eq(s.ratePlans.id, s.groupBlocks.ratePlanId))
      .where(and(eq(s.groupBlocks.propertyId, auth.propertyId), show === "upcoming" ? sql`${s.groupBlocks.endDate} > ${bd}` : show === "past" ? sql`${s.groupBlocks.endDate} <= ${bd}` : undefined))
      .orderBy(show === "past" ? desc(s.groupBlocks.startDate) : asc(s.groupBlocks.startDate)).limit(300);
    const picked = await pickup(db, rows.map((r) => r.g.id));
    const counts = rows.length ? await db.select({ id: s.reservations.groupBlockId, n: sql<number>`count(*)::int` }).from(s.reservations)
      .where(and(inArray(s.reservations.groupBlockId, rows.map((r) => r.g.id)), sql`${s.reservations.status} not in ('cancelled','no_show')`)).groupBy(s.reservations.groupBlockId) : [];
    return rows.map(({ g, company, rateCode }) => {
      const a = g.allotment as Allotment;
      const held = Object.values(a).reduce((x, m) => x + Object.values(m).reduce((y, n) => y + n, 0), 0);
      const p = picked.get(g.id);
      const pickedUp = p ? [...p.values()].reduce((x, n) => x + n, 0) : 0;
      return { ...g, company, rateCode, roomNightsHeld: held, roomNightsPickedUp: pickedUp, reservations: counts.find((c) => c.id === g.id)?.n ?? 0 };
    });
  });

  app.get("/groups/:id", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const g = await groupOr404(auth.propertyId, id);
    const nights = nightsBetween(g.startDate, g.endDate);
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name }).from(s.roomTypes)
      .where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    const picked = (await pickup(db, [id])).get(id);
    const a = g.allotment as Allotment;
    const grid = types.map((t) => ({ ...t, nights: nights.map((n) => {
      const held = a[t.id]?.[n] ?? 0, booked = picked?.get(`${t.id}|${n}`) ?? 0;
      return { date: n, held, booked, left: Math.max(0, held - booked) };
    }) }));
    const rooming = await db.select({
      id: s.reservations.id, conf: s.reservations.confirmationNumber, status: s.reservations.status, arrival: s.reservations.arrivalDate, departure: s.reservations.departureDate,
      guest: sql<string>`${s.guests.lastName} || ', ' || ${s.guests.firstName}`, roomType: s.roomTypes.code, room: s.rooms.number,
    }).from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .leftJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, s.reservations.id), eq(s.reservationRooms.state, "active")))
      .leftJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId)).leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .where(eq(s.reservations.groupBlockId, id)).orderBy(asc(s.guests.lastName));
    const [company] = g.companyAccountId ? await db.select({ id: s.companyAccounts.id, name: s.companyAccounts.name }).from(s.companyAccounts).where(eq(s.companyAccounts.id, g.companyAccountId)) : [];
    const [rate] = g.ratePlanId ? await db.select({ id: s.ratePlans.id, code: s.ratePlans.code, name: s.ratePlans.name }).from(s.ratePlans).where(eq(s.ratePlans.id, g.ratePlanId)) : [];
    return { group: g, nights, grid, rooming, company: company ?? null, rate: rate ?? null, businessDate: await today(auth) };
  });

  app.post("/groups", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const b = GroupBody.parse(req.body);
    if (b.endDate <= b.startDate) throw new HttpError(400, "Departure must be after the first night");
    if (nightsBetween(b.startDate, b.endDate).length > 60) throw new HttpError(400, "Groups are limited to 60 nights");
    if (b.cutoffDate && b.cutoffDate >= b.endDate) throw new HttpError(400, "The cutoff must be before the group leaves");
    await checkRefs(auth.propertyId, b);
    const allotment = await cleanAllotment(auth.propertyId, b.allotment, b.startDate, b.endDate);
    const [dup] = await db.select({ id: s.groupBlocks.id }).from(s.groupBlocks).where(and(eq(s.groupBlocks.propertyId, auth.propertyId), eq(s.groupBlocks.code, b.code)));
    if (dup) throw new HttpError(409, `Group code ${b.code} is already used`);
    return db.transaction(async (tx) => {
      if (b.status !== "cancelled") await checkCapacity(tx, auth.propertyId, null, allotment, {});
      const [row] = await tx.insert(s.groupBlocks).values({ ...b, companyAccountId: b.companyAccountId ?? null, ratePlanId: b.ratePlanId ?? null, cutoffDate: b.cutoffDate ?? null, allotment, propertyId: auth.propertyId, createdBy: auth.user.id }).returning();
      if (b.status !== "cancelled") await queueGroupInventory(tx, auth.propertyId, [allotment], "group created");
      await audit(tx, auth, req.ip, "group.created", "group", row!.id, null, { name: row!.name, code: row!.code, startDate: row!.startDate, endDate: row!.endDate, status: row!.status });
      return row;
    });
  });

  app.patch("/groups/:id", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = GroupBody.partial().strict().parse(req.body);
    const before = await groupOr404(auth.propertyId, id);
    const start = b.startDate ?? before.startDate, end = b.endDate ?? before.endDate;
    if (end <= start) throw new HttpError(400, "Departure must be after the first night");
    const cutoff = b.cutoffDate !== undefined ? b.cutoffDate : before.cutoffDate;
    if (cutoff && cutoff >= end) throw new HttpError(400, "The cutoff must be before the group leaves");
    await checkRefs(auth.propertyId, b);
    if (b.code && b.code !== before.code) {
      const [dup] = await db.select({ id: s.groupBlocks.id }).from(s.groupBlocks).where(and(eq(s.groupBlocks.propertyId, auth.propertyId), eq(s.groupBlocks.code, b.code), ne(s.groupBlocks.id, id)));
      if (dup) throw new HttpError(409, `Group code ${b.code} is already used`);
    }
    const prev = before.allotment as Allotment;
    const allotment = await cleanAllotment(auth.propertyId, b.allotment ?? prev, start, end);
    const status = b.status ?? before.status;
    return db.transaction(async (tx) => {
      const live = status !== "cancelled" && !before.releasedAt;
      if (live) await checkCapacity(tx, auth.propertyId, id, allotment, before.status === "cancelled" ? {} : prev);
      const [row] = await tx.update(s.groupBlocks).set({ ...b, allotment, updatedAt: new Date() }).where(eq(s.groupBlocks.id, id)).returning();
      await queueGroupInventory(tx, auth.propertyId, [prev, allotment], "group changed");
      await audit(tx, auth, req.ip, "group.updated", "group", id, { name: before.name, status: before.status, startDate: before.startDate, endDate: before.endDate, cutoffDate: before.cutoffDate },
        { name: row!.name, status: row!.status, startDate: row!.startDate, endDate: row!.endDate, cutoffDate: row!.cutoffDate, roomsHeldChanged: JSON.stringify(prev) !== JSON.stringify(allotment) || undefined });
      return row;
    });
  });

  /** Put unbooked held rooms back on sale now (before the cutoff). */
  app.post("/groups/:id/release", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const g = await groupOr404(auth.propertyId, id);
    if (g.releasedAt) throw new HttpError(409, "This group's rooms were already released");
    await db.transaction(async (tx) => {
      await tx.update(s.groupBlocks).set({ releasedAt: new Date(), updatedAt: new Date() }).where(eq(s.groupBlocks.id, id));
      await queueGroupInventory(tx, auth.propertyId, [g.allotment as Allotment], "group released");
      await audit(tx, auth, req.ip, "group.released", "group", id, null, { code: g.code });
    });
    return { ok: true };
  });

  /** Rooming list: book several named guests into the group at once. Each row succeeds or fails on its own. */
  app.post("/groups/:id/rooming-list", { preHandler: can("reservation.create") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const g = await groupOr404(auth.propertyId, id);
    const { rows } = z.object({ rows: z.array(z.object({
      firstName: z.string().trim().min(1).max(60), lastName: z.string().trim().min(1).max(60),
      roomTypeId: z.uuid(), arrivalDate: IsoDate.optional(), departureDate: IsoDate.optional(),
      adults: z.number().int().min(1).max(12).default(1), email: z.string().trim().max(200).optional(), phone: z.string().trim().max(30).optional(),
    })).min(1).max(200) }).parse(req.body);
    const bd = await today(auth);
    const results: { row: number; ok: boolean; confirmationNumber?: string; error?: string }[] = [];
    for (const [i, r] of rows.entries()) {
      try {
        const res = await createReservation(db, auth, bd, {
          guest: { firstName: r.firstName, lastName: r.lastName, email: r.email || null, phone: r.phone || null },
          arrivalDate: r.arrivalDate ?? g.startDate, departureDate: r.departureDate ?? g.endDate, roomTypeId: r.roomTypeId,
          channel: "direct", groupBlockId: id, adults: r.adults, children: 0, childrenUnder: 0,
        } as any, req);
        results.push({ row: i + 1, ok: true, confirmationNumber: (res as any).confirmationNumber });
      } catch (e: any) {
        results.push({ row: i + 1, ok: false, error: e?.message ?? "Failed" });
      }
    }
    return { created: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  });

  // ================================================================ Companies
  app.get("/companies", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await today(auth);
    return db.select({
      c: s.companyAccounts, rateCode: s.ratePlans.code,
      stays: sql<number>`(select count(*)::int from reservations r where r.company_account_id = ${s.companyAccounts.id} and r.status not in ('cancelled','no_show'))`,
      upcoming: sql<number>`(select count(*)::int from reservations r where r.company_account_id = ${s.companyAccounts.id} and r.status = 'confirmed' and r.arrival_date >= ${bd})`,
      inHouse: sql<number>`(select count(*)::int from reservations r where r.company_account_id = ${s.companyAccounts.id} and r.status = 'checked_in')`,
    }).from(s.companyAccounts).leftJoin(s.ratePlans, eq(s.ratePlans.id, s.companyAccounts.ratePlanId))
      .where(eq(s.companyAccounts.propertyId, auth.propertyId)).orderBy(asc(s.companyAccounts.name))
      .then((rows) => rows.map((r) => ({ ...r.c, rateCode: r.rateCode, stays: r.stays, upcoming: r.upcoming, inHouse: r.inHouse })));
  });

  app.get("/companies/:id", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [c] = await db.select().from(s.companyAccounts).where(and(eq(s.companyAccounts.id, id), eq(s.companyAccounts.propertyId, auth.propertyId)));
    if (!c) throw new HttpError(404, "Company not found");
    const stays = await db.select({
      id: s.reservations.id, conf: s.reservations.confirmationNumber, status: s.reservations.status, arrival: s.reservations.arrivalDate, departure: s.reservations.departureDate,
      guest: sql<string>`${s.guests.lastName} || ', ' || ${s.guests.firstName}`,
    }).from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(eq(s.reservations.companyAccountId, id)).orderBy(desc(s.reservations.arrivalDate)).limit(200);
    const groups = await db.select({ id: s.groupBlocks.id, code: s.groupBlocks.code, name: s.groupBlocks.name, startDate: s.groupBlocks.startDate, endDate: s.groupBlocks.endDate, status: s.groupBlocks.status })
      .from(s.groupBlocks).where(eq(s.groupBlocks.companyAccountId, id)).orderBy(desc(s.groupBlocks.startDate));
    return { company: c, stays, groups };
  });

  app.post("/companies", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const b = CompanyBody.parse(req.body);
    await checkRefs(auth.propertyId, b);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.companyAccounts).values({ ...b, ratePlanId: b.ratePlanId ?? null, creditLimitCents: b.creditLimitCents ?? null, propertyId: auth.propertyId }).returning();
      await audit(tx, auth, req.ip, "company.created", "company", row!.id, null, { name: row!.name });
      return row;
    });
  });

  app.patch("/companies/:id", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = CompanyBody.partial().strict().parse(req.body);
    await checkRefs(auth.propertyId, b);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.companyAccounts).where(and(eq(s.companyAccounts.id, id), eq(s.companyAccounts.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Company not found");
      const [row] = await tx.update(s.companyAccounts).set({ ...b, updatedAt: new Date() }).where(eq(s.companyAccounts.id, id)).returning();
      await audit(tx, auth, req.ip, "company.updated", "company", id, before, row);
      return row;
    });
  });
};

