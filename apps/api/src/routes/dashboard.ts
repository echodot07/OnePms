/**
 * Front-desk dashboard for one date (business date by default): arrivals,
 * departures with what each guest owes at check-out, stayovers, occupancy
 * and tonight's revenue.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { can, requireAuth } from "../auth.js";
import { businessDate } from "./auth.js";
import { checkoutPreview } from "../domain/folio.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const dashboardRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.get("/dashboard", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ date: IsoDate.optional() }).parse(req.query);
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, prop!.timezone);
    const d = q.date ?? bd;
    const isToday = d === bd;
    const r = s.reservations;

    const list = (where: ReturnType<typeof and>) => db.select({
      id: r.id, confirmationNumber: r.confirmationNumber, legacyConfirmation: r.legacyConfirmation, status: r.status,
      arrivalDate: r.arrivalDate, departureDate: r.departureDate, adults: r.adults, children: r.children, isGroup: sql<boolean>`${r.groupBlockId} is not null`,
      lastName: s.guests.lastName, firstName: s.guests.firstName, isVip: sql<boolean>`${s.guests.vipCode} is not null`,
      roomNumber: s.rooms.number, roomTypeCode: s.roomTypes.code, housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus,
      isTest: r.isTest,
    }).from(r)
      .innerJoin(s.guests, eq(s.guests.id, r.primaryGuestId))
      .leftJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .leftJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      // SHR mock test reservations are listed with a Test badge but never counted; removed ones never show.
      .where(and(eq(r.propertyId, auth.propertyId), sql`${r.integrationEnvironment} is distinct from 'mock_removed'`, where))
      .orderBy(asc(s.guests.lastName), asc(s.guests.firstName));

    const live = inArray(r.status, ["confirmed", "checked_in"]);
    // Today: whoever is still due (including anyone late). Other dates: that day's list.
    const arrivals = await list(isToday ? and(eq(r.status, "confirmed"), lte(r.arrivalDate, d)) : and(live, eq(r.arrivalDate, d)));
    const departuresRaw = await list(isToday ? and(eq(r.status, "checked_in"), lte(r.departureDate, d)) : and(live, eq(r.departureDate, d)));
    const real = <T extends { isTest: boolean }>(rows: T[]) => rows.filter((x) => !x.isTest);
    const stayovers = real(await list(and(isToday ? eq(r.status, "checked_in") : live, sql`${r.arrivalDate} < ${d}`, gt(r.departureDate, d))));
    const staying = real(await list(and(live, lte(r.arrivalDate, d), gt(r.departureDate, d))));
    const [done] = await db.select({
      arrived: sql<number>`count(*) filter (where ${r.arrivalDate} = ${d} and ${r.status} in ('checked_in','checked_out'))::int`,
      departed: sql<number>`count(*) filter (where ${r.departureDate} = ${d} and ${r.status} = 'checked_out')::int`,
    }).from(r).where(and(eq(r.propertyId, auth.propertyId), eq(r.isTest, false)));

    // What each departing guest owes at check-out (today only; nothing is posted).
    const departures: ((typeof departuresRaw)[number] & { checkout: Awaited<ReturnType<typeof checkoutPreview>> | null })[] = [];
    for (const x of departuresRaw) {
      departures.push(isToday ? { ...x, checkout: await checkoutPreview(db, auth.propertyId, x.id, bd) } : { ...x, checkout: null });
    }

    // Rooms and tonight's numbers.
    const [rooms] = await db.select({
      total: sql<number>`count(*)::int`,
      outOfOrder: sql<number>`count(*) filter (where exists (select 1 from room_blocks b where b.room_id = ${s.rooms.id} and b.released_at is null and b.start_date <= ${d} and b.end_date > ${d}))::int`,
    }).from(s.rooms).where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)));
    const ids = staying.map((x) => x.id);
    const tonight = ids.length ? await db.select({ cents: s.reservationNightlyRates.amountCents }).from(s.reservationNightlyRates)
      .innerJoin(s.reservationRooms, eq(s.reservationRooms.id, s.reservationNightlyRates.reservationRoomId))
      .where(and(inArray(s.reservationRooms.reservationId, ids), eq(s.reservationRooms.state, "active"), eq(s.reservationNightlyRates.stayDate, d))) : [];
    const revenueCents = tonight.reduce((a, t) => a + t.cents, 0);
    const available = rooms!.total - rooms!.outOfOrder;
    const sold = staying.length;

    // Rack rate tonight: lowest BAR price (a daily price wins over the standard one).
    const [bar] = await db.select({
      cents: sql<number | null>`min(coalesce(dr.amount_cents, ${s.ratePlanPrices.nightlyCents}))::int`,
    }).from(s.ratePlanPrices)
      .innerJoin(s.ratePlans, eq(s.ratePlans.id, s.ratePlanPrices.ratePlanId))
      .leftJoin(sql`daily_rates dr`, sql`dr.rate_plan_id = ${s.ratePlanPrices.ratePlanId} and dr.room_type_id = ${s.ratePlanPrices.roomTypeId} and dr.stay_date = ${d}`)
      .where(and(eq(s.ratePlans.propertyId, auth.propertyId), eq(s.ratePlans.code, "BAR")));

    const split = (rows: { isGroup: boolean }[]) => ({ transient: rows.filter((x) => !x.isGroup).length, group: rows.filter((x) => x.isGroup).length });
    return {
      date: d, businessDate: bd, isToday,
      arrivals, departures, stayoverCount: stayovers.length,
      tiles: {
        arrivals: { due: real(arrivals).length, done: done!.arrived, ...split(real(arrivals)) },
        departures: { due: real(departures).length, done: done!.departed, ...split(real(departures)) },
        stayovers: { count: stayovers.length, ...split(stayovers) },
        occupancy: {
          percent: available ? Math.round((sold / available) * 10000) / 100 : 0, sold, available, leftToSell: Math.max(0, available - sold),
          outOfOrder: rooms!.outOfOrder, adults: staying.reduce((a, x) => a + x.adults, 0), children: staying.reduce((a, x) => a + x.children, 0),
        },
        revenue: {
          barCents: bar?.cents ?? null, projectedCents: revenueCents,
          adrCents: sold ? Math.round(revenueCents / sold) : 0, revparCents: available ? Math.round(revenueCents / available) : 0,
        },
      },
    };
  });
};

