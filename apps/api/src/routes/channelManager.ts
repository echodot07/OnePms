/**
 * Channel Manager: the hotel's view of where it sells, through SHR Windsurfer
 * (the only channel connection for now). SHR passes prices, availability and
 * restrictions on to Expedia, Booking.com and Google, and sends their bookings
 * back as reservations.
 *
 * Nothing here talks to an OTA directly: every change goes into the SHR outbox
 * (crs_messages) like any other rate or restriction change.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { crsStatus, derivePrice, queueCrs } from "../domain/channels.js";
import { addDays, nightsBetween } from "../domain/dates.js";
import { ratePlansWithPrices } from "../domain/stay.js";
import { businessDate } from "./auth.js";

/** Where the hotel sells through SHR. Rate codes are the ones each site is fed. */
export const CHANNELS = [
  { code: "expedia", name: "Expedia", note: "Includes Hotels.com and Vrbo, through SHR.", rateCodes: ["EXP-NIGHT", "EXP-WEEK", "EXP-MONTH"], closable: true },
  { code: "booking_com", name: "Booking.com", note: "Through SHR.", rateCodes: ["BKG-NIGHT", "BKG-WEEK", "BKG-MONTH"], closable: true },
  // Google shows the brand (hotel) rate; stopping Google alone would stop the brand site too.
  { code: "google", name: "Google Hotels", note: "Shows your own rate (BAR) on Google, through SHR's brand connection.", rateCodes: ["BAR"], closable: false },
  { code: "shr_brand", name: "Brand website & call center", note: "SHR's own booking channels.", rateCodes: ["BAR", "WEEKLY", "MONTHLY"], closable: false },
  { code: "gds", name: "GDS (travel agents)", note: "Through SHR.", rateCodes: ["BAR"], closable: false },
] as const;
const CODES = CHANNELS.map((c) => c.code) as [string, ...string[]];

export const channelManagerRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const today = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };

  app.get("/channel-manager", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ days: z.coerce.number().int().min(7).max(31).default(14), roomTypeId: z.uuid().optional() }).parse(req.query);
    const pid = auth.propertyId;
    const bd = await today(pid);
    const dates = nightsBetween(bd, addDays(bd, q.days));
    const plans = (await ratePlansWithPrices(db, pid)).filter((p) => p.isActive);
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name }).from(s.roomTypes)
      .where(and(eq(s.roomTypes.propertyId, pid), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    const type = types.find((t) => t.id === q.roomTypeId) ?? types[0] ?? null;

    // SHR link
    const crs = await crsStatus(db, pid);
    const [out] = await db.select({
      lastSent: sql<string | null>`max(${s.crsMessages.createdAt}) filter (where ${s.crsMessages.status} = 'succeeded')`,
      failed: sql<number>`count(*) filter (where ${s.crsMessages.status} in ('failed_retrying','dead_letter'))::int`,
    }).from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.direction, "outbound"), eq(s.crsMessages.isTest, false)));
    const [inb] = await db.select({ lastIn: sql<string | null>`max(${s.crsMessages.createdAt})` }).from(s.crsMessages)
      .where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.direction, "inbound"), eq(s.crsMessages.isTest, false)));

    // Bookings by channel, last 30 days (made in that time) and upcoming arrivals.
    const since = new Date(Date.now() - 30 * 86_400_000);
    const stats = await db.select({
      channel: s.reservations.channel,
      booked: sql<number>`count(*) filter (where ${s.reservations.createdAt} >= ${since.toISOString()})::int`,
      cancelled: sql<number>`count(*) filter (where ${s.reservations.createdAt} >= ${since.toISOString()} and ${s.reservations.status} = 'cancelled')::int`,
      upcoming: sql<number>`count(*) filter (where ${s.reservations.arrivalDate} >= ${bd} and ${s.reservations.status} = 'confirmed')::int`,
      nights: sql<number>`coalesce(sum(case when ${s.reservations.createdAt} >= ${since.toISOString()} and ${s.reservations.status} <> 'cancelled' then (${s.reservations.departureDate} - ${s.reservations.arrivalDate}) else 0 end), 0)::int`,
      revenueCents: sql<number>`coalesce(sum((select coalesce(sum(n.amount_cents), 0) from reservation_rooms rr join reservation_nightly_rates n on n.reservation_room_id = rr.id where rr.reservation_id = reservations.id)) filter (where ${s.reservations.createdAt} >= ${since.toISOString()} and ${s.reservations.status} <> 'cancelled'), 0)::bigint`,
    }).from(s.reservations).where(and(eq(s.reservations.propertyId, pid), eq(s.reservations.isTest, false), inArray(s.reservations.channel, CODES as any))).groupBy(s.reservations.channel);

    // Stop-sell nights ahead on each rate code (rate-code-specific restrictions only).
    const planIds = plans.map((p) => p.id);
    const stops = planIds.length ? await db.select({ ratePlanId: s.rateRestrictions.ratePlanId, n: sql<number>`count(distinct ${s.rateRestrictions.stayDate})::int`, first: sql<string>`min(${s.rateRestrictions.stayDate})`, last: sql<string>`max(${s.rateRestrictions.stayDate})` })
      .from(s.rateRestrictions).where(and(eq(s.rateRestrictions.propertyId, pid), inArray(s.rateRestrictions.ratePlanId, planIds), eq(s.rateRestrictions.stopSell, true), gte(s.rateRestrictions.stayDate, bd)))
      .groupBy(s.rateRestrictions.ratePlanId) : [];

    const channels = CHANNELS.map((c) => {
      const mine = c.rateCodes.map((code) => plans.find((p) => p.code === code)).filter(Boolean) as typeof plans;
      const st = stats.find((x) => x.channel === c.code);
      const stopped = mine.map((p) => stops.find((x) => x.ratePlanId === p.id)).filter(Boolean) as typeof stops;
      return {
        code: c.code, name: c.name, note: c.note, closable: c.closable,
        rates: mine.map((p) => ({ id: p.id, code: p.code, name: p.name, parentCode: p.parentCode ?? null, derivedPercent: p.derivedPercent, derivedAmountCents: p.derivedAmountCents, priceCents: type ? p.prices[type.id] ?? null : null })),
        missingRates: c.rateCodes.filter((code) => !plans.some((p) => p.code === code)),
        stopSell: stopped.length ? { nights: Math.max(...stopped.map((x) => x.n)), from: stopped.map((x) => x.first).sort()[0], to: stopped.map((x) => x.last).sort().at(-1) } : null,
        last30: { booked: st?.booked ?? 0, cancelled: st?.cancelled ?? 0, roomNights: st?.nights ?? 0, revenueCents: Number(st?.revenueCents ?? 0) },
        upcomingArrivals: st?.upcoming ?? 0,
      };
    });

    // Price comparison: hotel rate vs what each OTA gets, per night, for one room type.
    const cmp = ["BAR", "EXP-NIGHT", "BKG-NIGHT"].map((code) => plans.find((p) => p.code === code)).filter(Boolean) as typeof plans;
    const baseIds = [...new Set(cmp.map((p) => p.parentRatePlanId ?? p.id))];
    const daily = type && baseIds.length ? await db.select().from(s.dailyRates).where(and(eq(s.dailyRates.roomTypeId, type.id), inArray(s.dailyRates.ratePlanId, baseIds), inArray(s.dailyRates.stayDate, dates))) : [];
    const restr = type ? await db.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.roomTypeId, type.id), inArray(s.rateRestrictions.stayDate, dates))) : [];
    const priceOn = (p: (typeof plans)[number], d: string) => {
      if (!type) return null;
      const base = plans.find((x) => x.id === (p.parentRatePlanId ?? p.id));
      const o = daily.find((x) => x.ratePlanId === (p.parentRatePlanId ?? p.id) && x.stayDate === d);
      if (p.parentRatePlanId) {
        const parentPrice = o?.amountCents ?? base?.prices[type.id];
        return parentPrice == null ? p.prices[type.id] ?? null : derivePrice(parentPrice, p.derivedPercent, p.derivedAmountCents);
      }
      return o?.amountCents ?? p.prices[type.id] ?? null;
    };
    const parity = {
      roomType: type, roomTypes: types, codes: cmp.map((p) => ({ id: p.id, code: p.code, name: p.name })),
      days: dates.map((d) => ({
        date: d,
        prices: Object.fromEntries(cmp.map((p) => [p.code, priceOn(p, d)])),
        stopped: Object.fromEntries(cmp.map((p) => [p.code, restr.some((r) => r.stayDate === d && r.stopSell && (r.ratePlanId === p.id || r.ratePlanId === null))])),
      })),
    };

    const recent = await db.select({
      id: s.reservations.id, conf: s.reservations.confirmationNumber, channel: s.reservations.channel, status: s.reservations.status, arrival: s.reservations.arrivalDate, departure: s.reservations.departureDate,
      otaConfirmation: s.reservations.otaConfirmation, createdAt: s.reservations.createdAt, guest: sql<string>`${s.guests.lastName} || ', ' || ${s.guests.firstName}`,
    }).from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(eq(s.reservations.propertyId, pid), eq(s.reservations.isTest, false), inArray(s.reservations.channel, CODES as any))).orderBy(desc(s.reservations.createdAt)).limit(15);
    const outbound = await db.select({ id: s.crsMessages.id, type: s.crsMessages.messageType, status: s.crsMessages.status, createdAt: s.crsMessages.createdAt, lastError: s.crsMessages.lastError })
      .from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.direction, "outbound"), eq(s.crsMessages.isTest, false), sql`${s.crsMessages.messageType} like 'ari_%'`))
      .orderBy(desc(s.crsMessages.createdAt)).limit(10);

    return {
      businessDate: bd,
      shr: { ...crs, lastSentAt: out?.lastSent ?? null, failed: out?.failed ?? 0, lastInboundAt: inb?.lastIn ?? null,
        lastCheckAt: (await db.select({ at: s.crsSyncState.checkedAt }).from(s.crsSyncState).where(eq(s.crsSyncState.propertyId, auth.propertyId)))[0]?.at ?? null },
      channels, parity, recent, outbound,
      can: { edit: auth.permissions.has("rate.edit"), resync: auth.permissions.has("integration.config") },
    };
  });

  /**
   * Stop (or start) selling on one channel for a date range: stop-sell on that
   * channel's rate codes for every room type. Other restrictions on those days
   * (minimum stay etc.) are kept. SHR gets the change like any restriction change.
   */
  app.post("/channel-manager/channels/:code/stop-sell", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { code } = z.object({ code: z.enum(CODES) }).parse(req.params);
    const b = z.object({ from: z.iso.date(), to: z.iso.date(), stop: z.boolean() }).parse(req.body);
    const ch = CHANNELS.find((c) => c.code === code)!;
    if (!ch.closable) throw new HttpError(400, `${ch.name} uses your own rate, so it can't be stopped on its own. Use stop-sell on the rate calendar instead.`);
    const bd = await today(auth.propertyId);
    if (b.from < bd) throw new HttpError(400, "Start date can't be in the past");
    if (b.to < b.from) throw new HttpError(400, "End date is before the start date");
    const dates = [...nightsBetween(b.from, b.to), b.to]; // "to" is the last night, included
    if (dates.length > 366) throw new HttpError(400, "One year at most");
    const plans = await db.select().from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, auth.propertyId), inArray(s.ratePlans.code, [...ch.rateCodes]), eq(s.ratePlans.isActive, true)));
    if (!plans.length) throw new HttpError(409, `${ch.name} has no active rate codes`);
    const types = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true)));
    return db.transaction(async (tx) => {
      for (const p of plans) {
        for (const t of types) {
          const existing = await tx.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.roomTypeId, t.id), eq(s.rateRestrictions.ratePlanId, p.id), inArray(s.rateRestrictions.stayDate, dates)));
          if (existing.length) await tx.update(s.rateRestrictions).set({ stopSell: b.stop, updatedBy: auth.user.id, updatedAt: new Date() }).where(inArray(s.rateRestrictions.id, existing.map((e) => e.id)));
          if (b.stop) {
            const missing = dates.filter((d) => !existing.some((e) => e.stayDate === d));
            if (missing.length) await tx.insert(s.rateRestrictions).values(missing.map((d) => ({ propertyId: auth.propertyId, roomTypeId: t.id, ratePlanId: p.id, stayDate: d, stopSell: true, updatedBy: auth.user.id })));
          } else {
            // Rows that held nothing but the stop-sell go away.
            await tx.delete(s.rateRestrictions).where(and(eq(s.rateRestrictions.roomTypeId, t.id), eq(s.rateRestrictions.ratePlanId, p.id), inArray(s.rateRestrictions.stayDate, dates),
              isNull(s.rateRestrictions.minStay), isNull(s.rateRestrictions.maxStay), eq(s.rateRestrictions.closedToArrival, false), eq(s.rateRestrictions.closedToDeparture, false)));
          }
        }
        await queueCrs(tx, auth.propertyId, "ari_restriction", { roomTypeIds: types.map((t) => t.id), ratePlanId: p.id, from: b.from, to: b.to, reason: `${ch.name} ${b.stop ? "stopped" : "reopened"}` });
      }
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: b.stop ? "channel.stop_sell" : "channel.reopened", subjectType: "channel", subjectId: code,
        after: { channel: ch.name, from: b.from, to: b.to, rateCodes: plans.map((p) => p.code) }, ipAddress: req.ip });
      return { ok: true, rateCodes: plans.map((p) => p.code), nights: dates.length, roomTypes: types.length };
    });
  });
};

