/**
 * Revenue management: price suggestions per room type per night, from simple
 * rules the hotel sets (Settings → Revenue management) and can see:
 *   start  = the rate code's standard price for the room type
 *   × occupancy band (how full the hotel is on the books, incl. group holds)
 *   × pace (many new bookings for that night in the last 7 days)
 *   × last minute (close to arrival and still empty)
 *   → kept between the floor and ceiling, rounded.
 * With nearby prices on (Google Hotels within N miles), the start is blended
 * with the local market: median nearby price ± the hotel's position, scaled
 * for bigger room types, weighted by "how much to follow the market".
 * Nothing changes until someone with rate.edit accepts suggestions; accepted
 * prices are saved as that night's price and sent to SHR like any rate change.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays, nightsBetween } from "../domain/dates.js";
import { adminSetting } from "../domain/adminSettings.js";
import { groupHolds } from "../domain/groups.js";
import { queueRateChange } from "../domain/channels.js";
import { ratePlansWithPrices } from "../domain/stay.js";
import { cachedMarket, marketForNights, marketKey, type MarketFetch } from "../domain/market.js";

type Rules = Awaited<ReturnType<typeof adminSetting<"revenue">>>;

export function roundPrice(cents: number, how: Rules["rounding"]) {
  if (how === "none") return Math.round(cents);
  if (how === "99") return Math.max(99, Math.round(cents / 100) * 100 - 1);
  return Math.round(cents / 100) * 100;
}

/** One suggestion, with the reasons in plain words. */
export function suggest(standardCents: number, o: { occupancy: number; pickup: number; daysOut: number; market?: { medianCents: number; count: number; typeRatio: number } | null }, r: Rules, floor?: number, ceiling?: number) {
  const reasons: string[] = [];
  let start = standardCents;
  const m = r.market;
  if (m?.enabled && o.market && o.market.count > 0 && m.weightPercent > 0) {
    const anchor = o.market.medianCents * (1 + m.positionPercent / 100) * o.market.typeRatio;
    start = Math.round(standardCents * (1 - m.weightPercent / 100) + anchor * (m.weightPercent / 100));
    reasons.push(`nearby median $${(o.market.medianCents / 100).toFixed(0)} (${o.market.count} hotels${m.positionPercent ? `, you ${m.positionPercent > 0 ? "+" : ""}${m.positionPercent}%` : ""}) → start $${(start / 100).toFixed(0)}`);
  }
  const band = [...r.bands].sort((a, b) => b.minOccupancy - a.minOccupancy).find((b) => o.occupancy >= b.minOccupancy);
  let factor = 1 + (band?.adjustPercent ?? 0) / 100;
  if (band?.adjustPercent) reasons.push(`${o.occupancy}% full → ${band.adjustPercent > 0 ? "+" : ""}${band.adjustPercent}%`);
  if (r.pacePercent && o.pickup >= r.paceBookings) { factor *= 1 + r.pacePercent / 100; reasons.push(`${o.pickup} new bookings this week → +${r.pacePercent}%`); }
  if (r.lastMinutePercent && o.daysOut <= r.lastMinuteDays && o.occupancy < r.lastMinuteBelowOccupancy) { factor *= 1 - r.lastMinutePercent / 100; reasons.push(`last minute, ${o.occupancy}% full → −${r.lastMinutePercent}%`); }
  let cents = roundPrice(start * factor, r.rounding);
  if (floor != null && cents < floor) { cents = floor; reasons.push("kept at your lowest price"); }
  if (ceiling != null && ceiling > 0 && cents > ceiling) { cents = ceiling; reasons.push("kept at your highest price"); }
  return { cents, reasons };
}

export const revenueRoutes = (ctx: Ctx, marketFetch?: MarketFetch): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const doFetch: MarketFetch = marketFetch ?? ((url) => fetch(url, { signal: AbortSignal.timeout(20_000) }) as any);
  const lastRefresh = new Map<string, number>();

  app.get("/revenue/suggestions", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ days: z.coerce.number().int().min(7).max(120).default(30) }).parse(req.query);
    const rules = await adminSetting(db, auth.propertyId, "revenue");
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, p!.timezone);
    const dates = nightsBetween(bd, addDays(bd, q.days));
    const plans = await ratePlansWithPrices(db, auth.propertyId);
    const plan = plans.find((x) => x.code === rules.rateCode && x.isActive);
    if (!plan) throw new HttpError(409, `Rate code ${rules.rateCode} wasn't found. Pick the rate code in Revenue settings.`);
    if (plan.parentRatePlanId) throw new HttpError(409, `${plan.code} follows another rate. Pick the rate it follows in Revenue settings.`);
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name, physical: sql<number>`(select count(*)::int from rooms r where r.room_type_id = "room_types"."id" and r.is_active)` })
      .from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    const inv = await db.select().from(s.roomTypeInventory).where(and(eq(s.roomTypeInventory.propertyId, auth.propertyId), inArray(s.roomTypeInventory.stayDate, dates)));
    const holds = await groupHolds(db, auth.propertyId, dates);
    const daily = await db.select().from(s.dailyRates).where(and(eq(s.dailyRates.ratePlanId, plan.id), inArray(s.dailyRates.stayDate, dates)));
    // Pace: rooms booked in the last 7 days, per night.
    const recent = await db.select({ start: s.reservationRooms.startDate, end: s.reservationRooms.endDate }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), gte(s.reservations.createdAt, new Date(Date.now() - 7 * 86_400_000)), eq(s.reservationRooms.state, "active"),
        sql`${s.reservations.status} not in ('cancelled','no_show')`, sql`${s.reservationRooms.endDate} > ${bd}`));
    const pickup = new Map<string, number>();
    for (const r of recent) for (const n of nightsBetween(r.start, r.end)) pickup.set(n, (pickup.get(n) ?? 0) + 1);

    const capacityTotal = types.reduce((a, t) => a + t.physical, 0);
    // Nearby prices already saved (no new searches here). The median is for the most basic room; bigger types scale by their standard price.
    const marketByNight = rules.market.enabled ? await cachedMarket(db, auth.propertyId, dates, rules.market) : new Map<string, { medianCents: number | null; count: number }>();
    const baseStandard = Math.min(...types.map((t) => plan.prices[t.id]).filter((c): c is number => c != null && c > 0));
    const rows = dates.map((date) => {
      const ooo = types.reduce((a, t) => a + (inv.find((i) => i.roomTypeId === t.id && i.stayDate === date)?.outOfOrder ?? 0), 0);
      const sold = types.reduce((a, t) => a + (inv.find((i) => i.roomTypeId === t.id && i.stayDate === date)?.sold ?? 0) + holds.held(t.id, date), 0);
      const capacity = Math.max(0, capacityTotal - ooo);
      const occupancy = capacity ? Math.min(100, Math.round((sold / capacity) * 100)) : 0;
      const mk = marketByNight.get(date) ?? null;
      const med = mk?.medianCents ?? null;
      const o = { occupancy, pickup: pickup.get(date) ?? 0, daysOut: nightsBetween(bd, date).length };
      return {
        date, occupancy, sold, capacity, pickup: o.pickup, marketMedianCents: med, marketCount: mk?.count ?? 0, marketSearched: !!mk,
        types: types.map((t) => {
          const standard = plan.prices[t.id];
          if (standard == null) return { roomTypeId: t.id, code: t.code, currentCents: null, suggestedCents: null, changePercent: 0, reasons: ["no standard price"], show: false };
          const current = daily.find((d) => d.roomTypeId === t.id && d.stayDate === date)?.amountCents ?? standard;
          const market = med != null && Number.isFinite(baseStandard) ? { medianCents: med, count: mk!.count, typeRatio: standard / baseStandard } : null;
          const sug = suggest(standard, { ...o, market }, rules, rules.floors[t.id], rules.ceilings[t.id]);
          const changePercent = current ? Math.round(((sug.cents - current) / current) * 1000) / 10 : 0;
          return { roomTypeId: t.id, code: t.code, standardCents: standard, currentCents: current, suggestedCents: sug.cents, changePercent, reasons: sug.reasons, show: Math.abs(changePercent) >= rules.minChangePercent };
        }),
      };
    });
    return { businessDate: bd, rateCode: plan.code, ratePlanId: plan.id, rules, marketReady: !!marketKey(), types: types.map((t) => ({ id: t.id, code: t.code, name: t.name, rooms: t.physical })), days: rows };
  });

  /**
   * Nearby hotels (within the radius) and their prices for the next nights, next to ours.
   * refresh=1 searches again now (costs one SerpApi search per night; at most every 10 minutes per hotel).
   */
  app.get("/revenue/market", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ refresh: z.enum(["0", "1"]).default("0"), nights: z.coerce.number().int().min(1).max(30).optional() }).parse(req.query);
    const rules = await adminSetting(db, auth.propertyId, "revenue");
    const m = rules.market;
    if (!m.query.trim()) return { setup: true, ready: !!marketKey(), rules: m, nights: [] };
    const refresh = q.refresh === "1";
    if (refresh) {
      if (!auth.permissions.has("rate.edit")) throw new HttpError(403, "You can't refresh nearby prices");
      const last = lastRefresh.get(auth.propertyId) ?? 0;
      if (Date.now() - last < 10 * 60_000) throw new HttpError(429, "Nearby prices were just refreshed. Try again in a few minutes.");
      lastRefresh.set(auth.propertyId, Date.now());
    }
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, p!.timezone);
    const nights = nightsBetween(bd, addDays(bd, q.nights ?? m.nightsAhead));
    const data = await marketForNights(db, auth.propertyId, nights, m, { fetch: doFetch, refresh });
    const plans = await ratePlansWithPrices(db, auth.propertyId);
    const plan = plans.find((x) => x.code === rules.rateCode);
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true)));
    const base = types.map((t) => ({ ...t, cents: plan?.prices[t.id] ?? null })).filter((t) => t.cents != null).sort((a, b) => a.cents! - b.cents!)[0];
    const daily = plan && base ? await db.select().from(s.dailyRates).where(and(eq(s.dailyRates.ratePlanId, plan.id), eq(s.dailyRates.roomTypeId, base.id), inArray(s.dailyRates.stayDate, nights))) : [];
    // Every hotel seen in the latest searches (for "this is my hotel" / "don't compare").
    const seen = new Map<string, any>();
    for (const n of data) for (const h of n.all) if (!seen.has(h.token)) seen.set(h.token, { token: h.token, name: h.name, hotelClass: h.hotelClass, lat: h.lat, lng: h.lng });
    return {
      setup: false, ready: !!marketKey(), rules: m, rateCode: plan?.code ?? rules.rateCode, baseRoomType: base?.code ?? null,
      nights: data.map((n) => ({
        date: n.date, fetchedAt: n.fetchedAt, count: n.count, medianCents: n.medianCents, lowCents: n.lowCents, highCents: n.highCents,
        ourCents: base ? daily.find((d) => d.stayDate === n.date)?.amountCents ?? base.cents : null,
        hotels: n.hotels.sort((a, b) => (a.distanceMiles ?? 99) - (b.distanceMiles ?? 99)),
      })),
      candidates: [...seen.values()],
    };
  });

  /** Accept suggestions: each becomes that night's price on the rate code (sent to SHR). */
  app.post("/revenue/apply", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ items: z.array(z.object({ date: z.iso.date(), roomTypeId: z.uuid(), amountCents: z.number().int().min(100).max(10_000_00) })).min(1).max(2000) }).parse(req.body);
    const rules = await adminSetting(db, auth.propertyId, "revenue");
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, p!.timezone);
    if (b.items.some((i) => i.date < bd)) throw new HttpError(400, "Past nights can't be changed");
    const [plan] = await db.select().from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, auth.propertyId), eq(s.ratePlans.code, rules.rateCode)));
    if (!plan || plan.parentRatePlanId) throw new HttpError(409, "Pick a rate code with its own prices in Revenue settings.");
    const typeIds = [...new Set(b.items.map((i) => i.roomTypeId))];
    const types = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), inArray(s.roomTypes.id, typeIds)));
    if (types.length !== typeIds.length) throw new HttpError(400, "Unknown room type");
    return db.transaction(async (tx) => {
      for (const i of b.items) {
        await tx.insert(s.dailyRates).values({ propertyId: auth.propertyId, ratePlanId: plan.id, roomTypeId: i.roomTypeId, stayDate: i.date, amountCents: i.amountCents, updatedBy: auth.user.id })
          .onConflictDoUpdate({ target: [s.dailyRates.ratePlanId, s.dailyRates.roomTypeId, s.dailyRates.stayDate], set: { amountCents: i.amountCents, updatedBy: auth.user.id, updatedAt: new Date() } });
      }
      const dates = b.items.map((i) => i.date).sort();
      await queueRateChange(tx, auth.propertyId, plan.id, { from: dates[0], to: dates[dates.length - 1], reason: "revenue suggestions accepted" });
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "revenue.applied", subjectType: "rate_plan", subjectId: plan.id,
        after: { rateCode: plan.code, prices: b.items.length, from: dates[0], to: dates[dates.length - 1] }, ipAddress: req.ip });
      return { ok: true, applied: b.items.length };
    });
  });
};
