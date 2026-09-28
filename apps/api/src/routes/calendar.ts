/**
 * Availability grid, room chart (tape chart), and the rates & restrictions
 * calendar. Daily prices override a rate code's standard price for a date;
 * restrictions (min stay, closed to arrival/departure, stop-sell) are
 * checked when booking.
 */
import type { FastifyPluginAsync } from "fastify";
import { groupHolds } from "../domain/groups.js";
import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { addDays, nightsBetween } from "../domain/dates.js";
import { ratePlansWithPrices } from "../domain/stay.js";
import { derivePrice, queueCrs, queueRateChange, unlinkRatePlan } from "../domain/channels.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Window = z.object({ from: IsoDate, days: z.coerce.number().int().min(1).max(62).default(14) });
const Weekdays = z.array(z.number().int().min(0).max(6)).min(1).max(7).optional();

/** Dates from..to inclusive, optionally only some weekdays (0 = Sunday). */
function datesIn(from: string, to: string, weekdays?: number[]) {
  if (to < from) throw new HttpError(400, "'To' is before 'From'");
  const all = nightsBetween(from, addDays(to, 1));
  if (all.length > 400) throw new HttpError(400, "Pick up to 400 days at a time");
  return weekdays ? all.filter((d) => weekdays.includes(new Date(d + "T00:00:00Z").getUTCDay())) : all;
}

export const calendarRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  // ---------------------------------------------------------------- Availability grid
  app.get("/calendar/availability", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const w = Window.parse(req.query);
    const dates = nightsBetween(w.from, addDays(w.from, w.days));
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const limit = prop!.overbookingEnabled ? prop!.defaultOverbookLimit : 0;
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name, physical: sql<number>`count(${s.rooms.id}) filter (where ${s.rooms.isActive})::int` })
      .from(s.roomTypes).leftJoin(s.rooms, eq(s.rooms.roomTypeId, s.roomTypes.id))
      .where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true))).groupBy(s.roomTypes.id).orderBy(asc(s.roomTypes.sortOrder));
    const inv = await db.select().from(s.roomTypeInventory).where(and(eq(s.roomTypeInventory.propertyId, auth.propertyId), inArray(s.roomTypeInventory.stayDate, dates)));
    const restr = await db.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.propertyId, auth.propertyId), inArray(s.rateRestrictions.stayDate, dates), isNull(s.rateRestrictions.ratePlanId)));
    const plans = await ratePlansWithPrices(db, auth.propertyId);
    const bar = plans.find((p) => p.code === "BAR");
    const daily = bar ? await db.select().from(s.dailyRates).where(and(eq(s.dailyRates.ratePlanId, bar.id), inArray(s.dailyRates.stayDate, dates))) : [];

    const holds = await groupHolds(db, auth.propertyId, dates);
    const rows = types.map((t) => ({
      ...t,
      days: dates.map((d) => {
        const i = inv.find((x) => x.roomTypeId === t.id && x.stayDate === d);
        const r = restr.find((x) => x.roomTypeId === t.id && x.stayDate === d);
        const sold = i?.sold ?? 0, ooo = i?.outOfOrder ?? 0, groupHeld = holds.held(t.id, d);
        return {
          date: d, sold, outOfOrder: ooo, groupHeld, available: t.physical - sold - ooo - groupHeld + limit,
          barCents: daily.find((x) => x.roomTypeId === t.id && x.stayDate === d)?.amountCents ?? bar?.prices[t.id] ?? null,
          stopSell: !!r?.stopSell, closedToArrival: !!r?.closedToArrival, closedToDeparture: !!r?.closedToDeparture, minStay: r?.minStay ?? null,
        };
      }),
    }));
    const totals = dates.map((d, i) => {
      const physical = rows.reduce((a, r) => a + r.physical, 0);
      const sold = rows.reduce((a, r) => a + r.days[i]!.sold, 0);
      const ooo = rows.reduce((a, r) => a + r.days[i]!.outOfOrder, 0);
      const held = rows.reduce((a, r) => a + r.days[i]!.groupHeld, 0);
      return { date: d, sold, groupHeld: held, available: physical - sold - ooo - held, occupancyPercent: physical - ooo ? Math.round((sold / (physical - ooo)) * 1000) / 10 : 0 };
    });
    return { dates, types: rows, totals };
  });

  // ---------------------------------------------------------------- Room chart
  app.get("/calendar/room-chart", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const w = Window.parse(req.query);
    const end = addDays(w.from, w.days);
    const rooms = await db.select({ id: s.rooms.id, number: s.rooms.number, roomTypeCode: s.roomTypes.code, housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus })
      .from(s.rooms).innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId))
      .where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true))).orderBy(sql`length(${s.rooms.number})`, asc(s.rooms.number));
    const stays = await db.select({
      reservationId: s.reservations.id, roomId: s.reservationRooms.roomId, start: s.reservationRooms.startDate, end: s.reservationRooms.endDate,
      status: s.reservations.status, conf: s.reservations.confirmationNumber,
      guest: sql<string>`${s.guests.lastName} || ', ' || ${s.guests.firstName}`,
    }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), sql`${s.reservationRooms.roomId} is not null`, sql`${s.reservationRooms.state} <> 'cancelled'`,
        sql`${s.reservations.status} in ('confirmed','checked_in','checked_out')`, lt(s.reservationRooms.startDate, end), sql`${s.reservationRooms.endDate} > ${w.from}`));
    const blocks = await db.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.propertyId, auth.propertyId), lt(s.roomBlocks.startDate, end), sql`${s.roomBlocks.endDate} > ${w.from}`, sql`${s.roomBlocks.endDate} > ${s.roomBlocks.startDate}`));
    const unassigned = await db.select({
      reservationId: s.reservations.id, roomTypeCode: s.roomTypes.code, start: s.reservationRooms.startDate, end: s.reservationRooms.endDate,
      conf: s.reservations.confirmationNumber, guest: sql<string>`${s.guests.lastName} || ', ' || ${s.guests.firstName}`,
    }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), isNull(s.reservationRooms.roomId), eq(s.reservationRooms.state, "active"),
        eq(s.reservations.status, "confirmed"), lt(s.reservationRooms.startDate, end), sql`${s.reservationRooms.endDate} > ${w.from}`))
      .orderBy(asc(s.reservationRooms.startDate));
    return { from: w.from, dates: nightsBetween(w.from, end), rooms, stays, blocks, unassigned };
  });

  // ---------------------------------------------------------------- Rates & restrictions calendar
  app.get("/calendar/rates", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = Window.extend({ ratePlanId: z.uuid() }).parse(req.query);
    const dates = nightsBetween(q.from, addDays(q.from, q.days));
    const plans = await ratePlansWithPrices(db, auth.propertyId);
    const plan = plans.find((p) => p.id === q.ratePlanId);
    if (!plan) throw new HttpError(404, "Rate code not found");
    const types = await db.select().from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    // A linked rate shows its parent's date prices ± its adjustment.
    const daily = (await db.select().from(s.dailyRates).where(and(eq(s.dailyRates.ratePlanId, plan.parentRatePlanId ?? plan.id), inArray(s.dailyRates.stayDate, dates))))
      .map((d) => (plan.parentRatePlanId ? { ...d, amountCents: derivePrice(d.amountCents, plan.derivedPercent, plan.derivedAmountCents) } : d));
    const restr = await db.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.propertyId, auth.propertyId), inArray(s.rateRestrictions.stayDate, dates),
      or(isNull(s.rateRestrictions.ratePlanId), eq(s.rateRestrictions.ratePlanId, plan.id))));
    return {
      dates, plan: { id: plan.id, code: plan.code, name: plan.name, priceUnit: plan.priceUnit, parentCode: plan.parentCode ?? null },
      plans: plans.filter((p) => p.isActive).map((p) => ({ id: p.id, code: p.code, name: p.name })),
      types: types.map((t) => ({
        id: t.id, code: t.code, name: t.name, standardCents: plan.prices[t.id] ?? null,
        days: dates.map((d) => {
          const o = daily.find((x) => x.roomTypeId === t.id && x.stayDate === d);
          const all = restr.find((x) => x.roomTypeId === t.id && x.stayDate === d && !x.ratePlanId);
          const own = restr.find((x) => x.roomTypeId === t.id && x.stayDate === d && x.ratePlanId === plan.id);
          const pick = <K extends "minStay" | "closedToArrival" | "closedToDeparture" | "stopSell">(k: K) => own?.[k] || all?.[k] || null;
          return {
            date: d, priceCents: o?.amountCents ?? plan.prices[t.id] ?? null, isOverride: !!o,
            minStay: pick("minStay"), closedToArrival: !!pick("closedToArrival"), closedToDeparture: !!pick("closedToDeparture"), stopSell: !!pick("stopSell"),
          };
        }),
      })),
    };
  });

  /** Set (or clear back to standard) the price for room types on many dates at once. */
  app.put("/calendar/rates", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      ratePlanId: z.uuid(), roomTypeIds: z.array(z.uuid()).min(1), from: IsoDate, to: IsoDate, weekdays: Weekdays,
      /** Per night. null = remove the override and use the standard price. */
      amountCents: z.number().int().min(0).max(10_000_00).nullable(),
    }).parse(req.body);
    const dates = datesIn(b.from, b.to, b.weekdays);
    return db.transaction(async (tx) => {
      const [plan] = await tx.select().from(s.ratePlans).where(and(eq(s.ratePlans.id, b.ratePlanId), eq(s.ratePlans.propertyId, auth.propertyId)));
      if (!plan) throw new HttpError(404, "Rate code not found");
      const types = await tx.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), inArray(s.roomTypes.id, b.roomTypeIds)));
      if (types.length !== b.roomTypeIds.length) throw new HttpError(400, "Unknown room type");
      // A price typed on a linked (OTA) rate cuts the link: it keeps today's prices as its own, then this change applies.
      const unlinkedFrom = await unlinkRatePlan(tx, auth.propertyId, plan, auth.user.id);
      if (unlinkedFrom) await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rate_plan.unlinked", subjectType: "rate_plan", subjectId: plan.id, before: { follows: unlinkedFrom }, after: { follows: null }, ipAddress: req.ip });
      for (const roomTypeId of b.roomTypeIds) {
        if (b.amountCents == null) {
          await tx.delete(s.dailyRates).where(and(eq(s.dailyRates.ratePlanId, plan.id), eq(s.dailyRates.roomTypeId, roomTypeId), inArray(s.dailyRates.stayDate, dates)));
        } else {
          await tx.insert(s.dailyRates).values(dates.map((d) => ({ propertyId: auth.propertyId, ratePlanId: plan.id, roomTypeId, stayDate: d, amountCents: b.amountCents!, updatedBy: auth.user.id })))
            .onConflictDoUpdate({ target: [s.dailyRates.ratePlanId, s.dailyRates.roomTypeId, s.dailyRates.stayDate], set: { amountCents: b.amountCents, updatedBy: auth.user.id, updatedAt: new Date() } });
        }
      }
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rates.daily_changed", subjectType: "rate_plan", subjectId: plan.id,
        after: { rateCode: plan.code, roomTypeIds: b.roomTypeIds, from: b.from, to: b.to, weekdays: b.weekdays ?? null, days: dates.length, amountCents: b.amountCents }, ipAddress: req.ip });
      await queueRateChange(tx, auth.propertyId, plan.id, { from: b.from, to: b.to, dateOverride: b.amountCents });
      return { ok: true, days: dates.length, unlinkedFrom };
    });
  });

  /** Set restrictions for room types on many dates. ratePlanId null = applies to every rate code. */
  app.put("/calendar/restrictions", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      roomTypeIds: z.array(z.uuid()).min(1), ratePlanId: z.uuid().nullable(), from: IsoDate, to: IsoDate, weekdays: Weekdays,
      minStay: z.number().int().min(1).max(365).nullable(), maxStay: z.number().int().min(1).max(365).nullable().optional(),
      closedToArrival: z.boolean(), closedToDeparture: z.boolean(), stopSell: z.boolean(),
    }).parse(req.body);
    if (b.minStay && b.maxStay && b.maxStay < b.minStay) throw new HttpError(400, "Maximum stay can't be shorter than the minimum stay");
    const dates = datesIn(b.from, b.to, b.weekdays);
    const clear = !b.minStay && !b.maxStay && !b.closedToArrival && !b.closedToDeparture && !b.stopSell;
    return db.transaction(async (tx) => {
      const types = await tx.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), inArray(s.roomTypes.id, b.roomTypeIds)));
      if (types.length !== b.roomTypeIds.length) throw new HttpError(400, "Unknown room type");
      for (const roomTypeId of b.roomTypeIds) {
        const planMatch = b.ratePlanId ? eq(s.rateRestrictions.ratePlanId, b.ratePlanId) : isNull(s.rateRestrictions.ratePlanId);
        await tx.delete(s.rateRestrictions).where(and(eq(s.rateRestrictions.roomTypeId, roomTypeId), planMatch, inArray(s.rateRestrictions.stayDate, dates)));
        if (!clear) {
          await tx.insert(s.rateRestrictions).values(dates.map((d) => ({
            propertyId: auth.propertyId, roomTypeId, ratePlanId: b.ratePlanId, stayDate: d, minStay: b.minStay, maxStay: b.maxStay ?? null,
            closedToArrival: b.closedToArrival, closedToDeparture: b.closedToDeparture, stopSell: b.stopSell, updatedBy: auth.user.id,
          })));
        }
      }
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "rates.restrictions_changed", subjectType: "room_type", subjectId: b.roomTypeIds.join(","),
        after: { ...b, days: dates.length }, ipAddress: req.ip });
      // The CRS gets the restrictions for these dates (sent later by the background sender).
      await queueCrs(tx, auth.propertyId, "ari_restriction", { roomTypeIds: b.roomTypeIds, ratePlanId: b.ratePlanId, from: b.from, to: b.to });
      return { ok: true, days: dates.length };
    });
  });
};
