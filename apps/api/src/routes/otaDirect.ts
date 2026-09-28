/**
 * Direct Expedia / Booking.com connections, PREPARED ONLY.
 *
 * Both OTAs only let approved connectivity partners connect (Expedia: EG
 * Connectivity Hub — Availability and Rates API, Booking APIs, Product API;
 * Booking.com: Connectivity APIs — Rates & Availability API, Reservations API,
 * XML/B.XML/JSON). Until OnePMS is approved and certified:
 *  - mode is "off" or "test"; nothing is ever sent to an OTA;
 *  - the hotel maps its room types and rate codes to the OTA's ids;
 *  - "preview" shows exactly what would be sent (rooms left, prices, restrictions) in a neutral form;
 *  - "test booking" runs an OTA-style booking through OnePMS (marked TEST).
 * TODO(EXPEDIA-DOCS): message format, auth and endpoints from the partner docs once approved.
 * TODO(BOOKING-DOCS): same for Booking.com.
 * SHR keeps distributing to these OTAs meanwhile; going direct later must switch SHR off for that OTA first.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays, nightsBetween } from "../domain/dates.js";
import { nightlyRates, sellableByNight } from "../domain/stay.js";
import { cancelReservation, createReservation } from "./reservations.js";

const CHANNELS = {
  expedia: { name: "Expedia", source: "EXPEDIA", docs: "https://developers.expediagroup.com/supply/lodging/docs/avail_and_rate_apis/avail_rates/reference/glossary/", program: "Expedia Group Connectivity Partner (EG Connectivity Hub)" },
  booking_com: { name: "Booking.com", source: "BOOKING", docs: "https://developers.booking.com/connectivity/docs", program: "Booking.com Connectivity Partner" },
} as const;
type Channel = keyof typeof CHANNELS;
const ChannelParam = z.object({ channel: z.enum(["expedia", "booking_com"]) });
const OtaId = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,40}$/, "OTA ids: letters, numbers, - _ . : (up to 40)");

async function connection(db: Db, propertyId: string, channel: Channel) {
  const [row] = await db.select().from(s.otaConnections).where(and(eq(s.otaConnections.propertyId, propertyId), eq(s.otaConnections.channel, channel)));
  if (row) return row;
  await db.insert(s.otaConnections).values({ propertyId, channel }).onConflictDoNothing();
  const [again] = await db.select().from(s.otaConnections).where(and(eq(s.otaConnections.propertyId, propertyId), eq(s.otaConnections.channel, channel)));
  return again!;
}

/** Test bookings act as "<OTA> (test)", a OnePMS user that can't sign in. */
async function otaActor(db: Db, propertyId: string, channel: Channel): Promise<AuthContext> {
  const email = `ota-${channel}-test+${propertyId}@onepms.invalid`;
  let [user] = await db.select().from(s.users).where(eq(s.users.email, email));
  if (!user) [user] = await db.insert(s.users).values({ email, displayName: `${CHANNELS[channel].name} (test)`, passwordHash: null, isActive: false }).onConflictDoNothing().returning();
  if (!user) [user] = await db.select().from(s.users).where(eq(s.users.email, email));
  return { sessionId: `ota-${channel}-test`, user: user!, propertyId, roleName: `${CHANNELS[channel].name} (test)`, permissions: new Set(["reservation.create", "reservation.cancel", "guest.edit", "rate.override"]), mfaSetupRequired: false, origin: { source: `${channel} test` } };
}

export const otaDirectRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const today = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };

  app.get("/ota-direct", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name }).from(s.roomTypes)
      .where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    const plans = await db.select({ id: s.ratePlans.id, code: s.ratePlans.code, name: s.ratePlans.name }).from(s.ratePlans)
      .where(and(eq(s.ratePlans.propertyId, auth.propertyId), eq(s.ratePlans.isActive, true))).orderBy(asc(s.ratePlans.code));
    const [shr] = await db.select({ environment: s.integrationConnections.environment }).from(s.integrationConnections).where(eq(s.integrationConnections.propertyId, auth.propertyId)).limit(1).catch(() => [] as any[]);
    const out = [];
    for (const channel of Object.keys(CHANNELS) as Channel[]) {
      const c = await connection(db, auth.propertyId, channel);
      const rooms = c.roomMap as Record<string, string>, rates = c.rateMap as Record<string, string>;
      const tests = await db.select({ n: sql<number>`count(*)::int` }).from(s.reservations)
        .where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.integrationEnvironment, `ota_test_${channel}`), eq(s.reservations.status, "confirmed")));
      out.push({
        ...c, name: CHANNELS[channel].name, docs: CHANNELS[channel].docs, program: CHANNELS[channel].program, openTestBookings: tests[0]?.n ?? 0,
        checklist: [
          { key: "partner", label: `OnePMS approved as a ${CHANNELS[channel].program}`, done: false, note: "Apply with the OTA. Only approved partners get API access." },
          { key: "hotelId", label: `This hotel's ${CHANNELS[channel].name} id entered`, done: !!c.otaHotelId },
          { key: "rooms", label: "Every room type mapped", done: types.length > 0 && types.every((t) => rooms[t.id]) },
          { key: "rates", label: "At least one rate code mapped", done: Object.keys(rates).length > 0 },
          { key: "test", label: "Test booking run in OnePMS", done: !!c.lastTestAt },
          { key: "certified", label: `Certification passed with ${CHANNELS[channel].name}`, done: false, note: "Their team tests the connection before it goes live." },
        ],
      });
    }
    return { channels: out, roomTypes: types, ratePlans: plans, shr: shr ?? null, liveAvailable: false };
  });

  app.put("/ota-direct/:channel", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { channel } = ChannelParam.parse(req.params);
    const b = z.object({
      mode: z.enum(["off", "test"]).optional(),
      otaHotelId: OtaId.nullable().optional(),
      roomMap: z.record(z.uuid(), OtaId).optional(),
      rateMap: z.record(z.uuid(), OtaId).optional(),
      notes: z.string().trim().max(1000).nullable().optional(),
    }).strict().parse(req.body);
    if (b.roomMap && Object.keys(b.roomMap).length) {
      const ok = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), inArray(s.roomTypes.id, Object.keys(b.roomMap))));
      if (ok.length !== Object.keys(b.roomMap).length) throw new HttpError(400, "Unknown room type in the mapping");
      if (new Set(Object.values(b.roomMap)).size !== Object.values(b.roomMap).length) throw new HttpError(400, "Two room types can't share the same OTA room id");
    }
    if (b.rateMap && Object.keys(b.rateMap).length) {
      const ok = await db.select({ id: s.ratePlans.id }).from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, auth.propertyId), inArray(s.ratePlans.id, Object.keys(b.rateMap))));
      if (ok.length !== Object.keys(b.rateMap).length) throw new HttpError(400, "Unknown rate code in the mapping");
    }
    const before = await connection(db, auth.propertyId, channel);
    const [row] = await db.update(s.otaConnections).set({ ...b, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.otaConnections.id, before.id)).returning();
    await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "ota_direct.updated", subjectType: "ota_connection", subjectId: before.id,
      before: { mode: before.mode, otaHotelId: before.otaHotelId }, after: { channel, mode: row!.mode, otaHotelId: row!.otaHotelId, rooms: Object.keys(row!.roomMap as object).length, rates: Object.keys(row!.rateMap as object).length }, ipAddress: req.ip });
    return row;
  });

  /** Exactly what would be sent to the OTA (neutral form): rooms left, prices, restrictions per mapped room/rate per night. */
  app.get("/ota-direct/:channel/preview", { preHandler: can("rate.view") }, async (req) => {
    const auth = requireAuth(req);
    const { channel } = ChannelParam.parse(req.params);
    const q = z.object({ days: z.coerce.number().int().min(1).max(31).default(7) }).parse(req.query);
    const c = await connection(db, auth.propertyId, channel);
    const rooms = c.roomMap as Record<string, string>, rates = c.rateMap as Record<string, string>;
    if (!Object.keys(rooms).length || !Object.keys(rates).length) throw new HttpError(409, "Map at least one room type and one rate code first.");
    const bd = await today(auth.propertyId);
    const nights = nightsBetween(bd, addDays(bd, q.days));
    const restr = await db.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.propertyId, auth.propertyId), inArray(s.rateRestrictions.stayDate, nights),
      or(isNull(s.rateRestrictions.ratePlanId), inArray(s.rateRestrictions.ratePlanId, Object.keys(rates)))));
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code }).from(s.roomTypes).where(inArray(s.roomTypes.id, Object.keys(rooms)));
    const plans = await db.select({ id: s.ratePlans.id, code: s.ratePlans.code }).from(s.ratePlans).where(inArray(s.ratePlans.id, Object.keys(rates)));
    const updates = [];
    for (const t of types) {
      const left = await sellableByNight(db, auth.propertyId, t.id, nights);
      const ratesOut = [];
      for (const p of plans) {
        const prices = await nightlyRates(db, auth.propertyId, t.id, nights, p.id).catch(() => [] as { date: string; rateCents: number }[]);
        ratesOut.push({ ratePlanCode: p.code, otaRatePlanId: rates[p.id], nights: nights.map((n) => {
          const all = restr.find((r) => r.roomTypeId === t.id && r.stayDate === n && !r.ratePlanId);
          const own = restr.find((r) => r.roomTypeId === t.id && r.stayDate === n && r.ratePlanId === p.id);
          return { date: n, priceCents: prices.find((x) => x.date === n)?.rateCents ?? null, minStay: own?.minStay ?? all?.minStay ?? null,
            closedToArrival: !!(own?.closedToArrival || all?.closedToArrival), closedToDeparture: !!(own?.closedToDeparture || all?.closedToDeparture), stopSell: !!(own?.stopSell || all?.stopSell) };
        }) });
      }
      updates.push({ roomTypeCode: t.code, otaRoomId: rooms[t.id], availability: left.map((l) => ({ date: l.date, roomsLeft: l.count })), rates: ratesOut });
    }
    return { channel, otaHotelId: c.otaHotelId, sent: false, note: `Preview only. Nothing is sent to ${CHANNELS[channel].name} until OnePMS is an approved, certified partner.`, from: bd, days: q.days, updates };
  });

  /** An OTA-style booking run through OnePMS (TEST): mapped room + rate, OTA confirmation number, source EXPEDIA / BOOKING. */
  app.post("/ota-direct/:channel/test-booking", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { channel } = ChannelParam.parse(req.params);
    const b = z.object({ arrival: z.iso.date().optional(), nights: z.number().int().min(1).max(14).default(2), otaRoomId: OtaId.optional() }).parse(req.body ?? {});
    const c = await connection(db, auth.propertyId, channel);
    if (c.mode !== "test") throw new HttpError(409, `Turn on test mode for ${CHANNELS[channel].name} first.`);
    const rooms = Object.entries(c.roomMap as Record<string, string>), rates = Object.entries(c.rateMap as Record<string, string>);
    const room = b.otaRoomId ? rooms.find(([, v]) => v === b.otaRoomId) : rooms[0];
    if (!room) throw new HttpError(400, b.otaRoomId ? `No room type is mapped to ${CHANNELS[channel].name} room ${b.otaRoomId}.` : "Map a room type first.");
    if (!rates.length) throw new HttpError(400, "Map a rate code first.");
    const bd = await today(auth.propertyId);
    const arrival = b.arrival ?? addDays(bd, 7);
    const otaConf = `TEST-${randomBytes(4).toString("hex").toUpperCase()}`;
    const actor = await otaActor(db, auth.propertyId, channel);
    let result: string;
    try {
      const res = await createReservation(db, actor, bd, {
        guest: { firstName: "Test", lastName: `${CHANNELS[channel].name} Guest`, email: null, phone: null },
        arrivalDate: arrival, departureDate: addDays(arrival, b.nights), roomTypeId: room[0], ratePlanId: rates[0]![0],
        adults: 2, children: 0, childrenUnder: 0, channel, sourceCode: CHANNELS[channel].source, overrideRestrictions: true,
        comments: `TEST booking from the ${CHANNELS[channel].name} direct-connection test (${CHANNELS[channel].name} room ${room[1]}, rate ${rates[0]![1]}).`,
      } as any, { ip: req.ip }, { values: { isTest: true, integrationEnvironment: `ota_test_${channel}`, otaConfirmation: otaConf, externalReservationId: otaConf } });
      result = `Created ${res.confirmationNumber} (${otaConf})`;
      await db.update(s.otaConnections).set({ lastTestAt: new Date(), lastTestResult: result }).where(eq(s.otaConnections.id, c.id));
      await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "ota_direct.test_booking", subjectType: "ota_connection", subjectId: c.id, after: { channel, confirmationNumber: res.confirmationNumber, otaConfirmation: otaConf }, ipAddress: req.ip });
      return { ok: true, confirmationNumber: res.confirmationNumber, otaConfirmation: otaConf, reservationId: res.id };
    } catch (e: any) {
      result = `Refused: ${e?.message ?? "error"}`;
      await db.update(s.otaConnections).set({ lastTestResult: result }).where(eq(s.otaConnections.id, c.id));
      throw e;
    }
  });

  /** Cancel this channel's open test bookings (rooms go back on sale). */
  app.post("/ota-direct/:channel/clear-tests", { preHandler: can("rate.edit") }, async (req) => {
    const auth = requireAuth(req);
    const { channel } = ChannelParam.parse(req.params);
    const rows = await db.select({ id: s.reservations.id }).from(s.reservations).where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.isTest, true),
      eq(s.reservations.integrationEnvironment, `ota_test_${channel}`), eq(s.reservations.status, "confirmed")));
    const actor = await otaActor(db, auth.propertyId, channel);
    for (const r of rows) await cancelReservation(db, actor, r.id, "Direct-connection test cleared", { ip: req.ip });
    return { cancelled: rows.length };
  });
};
