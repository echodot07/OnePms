import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, stationOf, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { assertNoDnr } from "../domain/dnr.js";
import { runAutomations } from "../domain/automations.js";
import { adminSetting } from "../domain/adminSettings.js";
import { businessDate } from "./auth.js";
import { interfaceConfig } from "../domain/interfaces.js";
import { addDays, maxDate, nightsBetween } from "../domain/dates.js";
import { applyDepositToFolio, captureDepositHold, checkoutPreview, checkoutUpTo, folioBalance, getOrCreateFolio, openShiftFor, postNights, returnDepositNow } from "../domain/folio.js";
import { adjustInventory, availability, nightlyRates, pickRatePlan, ratePlansWithPrices, restrictionProblems, totals, withTax } from "../domain/stay.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Id = z.object({ id: z.uuid() });
const MAX_NIGHTS = 365;
const opt = <T extends z.ZodType>(t: T) => t.nullable().optional();
const str = (max = 200) => opt(z.string().trim().max(max).transform((v) => v || null));

/** Guest profile fields editable from the reservation screen. */
const GuestFields = z.object({
  firstName: z.string().trim().min(1, "first name is required"),
  lastName: z.string().trim().min(1, "last name is required"),
  email: opt(z.string().trim().toLowerCase().transform((v) => v || null).pipe(z.email().nullable())),
  phone: str(30), phoneType: str(20),
  address: str(300), city: str(100), region: str(50), postalCode: str(20), country: str(2),
  idType: str(20),
  /** Only the last 4 characters are kept. */
  idNumber: str(40),
  vipCode: str(20),
  emailOptOut: z.boolean().optional(), optOutReason: str(20),
  communicationOptIn: z.boolean().optional(), doNotShare: z.boolean().optional(), isPrivate: z.boolean().optional(),
});

/** Reservation fields that don't change dates, room or rate. */
const DetailFields = z.object({
  adults: z.number().int().min(1).max(12),
  children: z.number().int().min(0).max(12),
  childrenUnder: z.number().int().min(0).max(12).default(0),
  sourceCode: str(20), marketCode: str(20), guaranteeType: str(20), paymentType: str(20),
  billingReference: str(100), nextPaymentDue: opt(IsoDate),
  eta: opt(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM")),
  travelAgent: str(), booker: str(), corporateName: str(),
  /** Company account the stay is for (direct bill / negotiated rate). */
  companyAccountId: opt(z.uuid()),
  specialRequests: str(2000), comments: str(4000),
  hasNoVehicle: z.boolean().optional(), licensePlate: str(15), plateRegion: str(10), vehicleDescription: str(200),
  saveDefaultPayment: z.boolean().optional(),
  taxExempt: z.boolean().optional(), taxExemptReason: str(200), taxExemptId: str(60),
  otherNames: z.array(z.object({ firstName: z.string().trim().min(1), lastName: z.string().trim().min(1) })).max(11).optional(),
});

const CreateBody = DetailFields.extend({
  guest: GuestFields.partial().extend({ id: z.uuid().optional() }),
  arrivalDate: IsoDate,
  departureDate: IsoDate,
  roomTypeId: z.uuid(),
  roomId: opt(z.uuid()),
  channel: z.enum(["direct", "phone", "walk_in"]),
  /** Omit to pick automatically by length of stay (or the group's / company's rate). */
  ratePlanId: opt(z.uuid()),
  /** Book into a group: uses one of the group's held rooms. */
  groupBlockId: opt(z.uuid()),
  rateOverrideCents: opt(z.number().int().min(0).max(10_000_00)),
  checkInNow: z.boolean().optional(),
  /** Walk-ins when the hotel requires ID at check-in: the scan staff just reviewed. */
  idScanId: opt(z.uuid()),
  /** Book despite stop-sell / min stay / closed dates (managers only). */
  overrideRestrictions: z.boolean().optional(),
  /** Staff saw the do-not-rent warning and continue (a strong match needs a manager). */
  dnrAcknowledged: z.boolean().optional(),
});

const PatchBody = DetailFields.partial().extend({ guest: GuestFields.partial().optional() }).strict();

type ChannelCode = (typeof s.channelCode.enumValues)[number];
/** What createReservation needs; the front desk sends a subset of channels, the CRS any channel. */
export type CreateInput = Omit<z.output<typeof CreateBody>, "channel"> & { channel: ChannelCode };
export type GuestDetails = z.input<typeof GuestFields>;
export type ReservationPatch = z.output<typeof PatchBody>;
/** Only the client IP is used from the request (for the change history). */
export type ReqMeta = { ip: string };
export type CreateExtras = {
  /** Price per night (cents) sold by the CRS, instead of our own rate prices. */
  nightly?: Record<string, number>;
  /** Extra reservation columns: CRS / OTA / channel numbers, test flags. */
  values?: Partial<typeof s.reservations.$inferInsert>;
};
/** Parses front-desk style input (used by the SHR mapper so both go through the same validation). */
export const parseCreateInput = (v: unknown) => CreateBody.extend({ channel: z.enum(s.channelCode.enumValues) }).parse(v) as CreateInput;
export const parsePatchInput = (v: unknown) => PatchBody.parse(v);

const CONF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const newConfirmation = () => "H" + [...randomBytes(7)].map((b) => CONF_ALPHABET[b % CONF_ALPHABET.length]).join("");
const pgCode = (e: any) => e?.cause?.code ?? e?.code;
const last4 = (v: string | null | undefined) => (v ? v.replace(/[^0-9A-Za-z]/g, "").slice(-4) || null : v);

export const reservationRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  const today = async (auth: AuthContext) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return businessDate(ctx, auth.propertyId, p!.tz);
  };

  // ---------------------------------------------------------------- Quote
  app.get("/availability", async (req) => {
    const auth = requireAuth(req);
    const q = z.object({
      arrival: IsoDate, departure: IsoDate, ratePlanId: z.uuid().optional(),
      rateOverrideCents: z.coerce.number().int().min(0).max(10_000_00).optional(),
      taxExempt: z.enum(["0", "1"]).optional(),
      groupBlockId: z.uuid().optional(),
    }).parse(req.query);
    const nights = nightsBetween(q.arrival, q.departure);
    if (!nights.length) throw new HttpError(400, "Departure must be after arrival");
    if (nights.length > MAX_NIGHTS) throw new HttpError(400, `Stays are limited to ${MAX_NIGHTS} nights`);
    const plans = await ratePlansWithPrices(db, auth.propertyId);
    const types = await availability(db, auth.propertyId, q.arrival, q.departure, { groupBlockId: q.groupBlockId ?? null });
    const rows = await Promise.all(types.map(async (t) => {
      const chosen = q.ratePlanId ? { plan: plans.find((p) => p.id === q.ratePlanId) ?? null, warning: null } : pickRatePlan(plans, nights.length, t.id);
      const plan = chosen.plan;
      const restrictions = await restrictionProblems(db, auth.propertyId, t.id, plan?.id ?? null, q.arrival, q.departure);
      if (!plan || (plan.prices[t.id] == null && q.rateOverrideCents == null)) {
        return { ...t, ratePlan: plan && { id: plan.id, code: plan.code, name: plan.name }, warning: chosen.warning, restrictions, quote: null };
      }
      const priced = q.rateOverrideCents != null
        ? nights.map((date) => ({ date, rateCents: q.rateOverrideCents! }))
        : await nightlyRates(db, auth.propertyId, t.id, nights, plan.id);
      const quote = await withTax(db, auth.propertyId, priced, 0, { taxExempt: q.taxExempt === "1" });
      const tot = totals(quote);
      return { ...t, ratePlan: { id: plan.id, code: plan.code, name: plan.name }, warning: chosen.warning, restrictions, quote: { ...tot, avgRateCents: Math.round(tot.roomCents / nights.length) } };
    }));
    return { nights: nights.length, plans: plans.filter((p) => p.isActive).map((p) => ({ id: p.id, code: p.code, name: p.name, minNights: p.minNights, maxNights: p.maxNights })), types: rows };
  });

  /** Rooms free for these dates (for assigning or moving). */
  app.get("/available-rooms", async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ roomTypeId: z.uuid().optional(), from: IsoDate, to: IsoDate, excludeReservationId: z.uuid().optional() }).parse(req.query);
    const busy = db.select({ roomId: s.reservationRooms.roomId }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .where(and(
        eq(s.reservationRooms.state, "active"), sql`${s.reservationRooms.roomId} is not null`,
        sql`${s.reservationRooms.startDate} < ${q.to}`, sql`${s.reservationRooms.endDate} > ${q.from}`,
        q.excludeReservationId ? sql`${s.reservations.id} <> ${q.excludeReservationId}` : sql`true`,
      ));
    return db.select({
      id: s.rooms.id, number: s.rooms.number, roomTypeId: s.rooms.roomTypeId, roomTypeCode: s.roomTypes.code,
      housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus,
    }).from(s.rooms).innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId))
      .where(and(
        eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true),
        q.roomTypeId ? eq(s.rooms.roomTypeId, q.roomTypeId) : sql`true`,
        sql`${s.rooms.id} not in ${busy}`,
        sql`not exists (select 1 from room_blocks b where b.room_id = ${s.rooms.id} and b.released_at is null and b.start_date < ${q.to} and b.end_date > ${q.from})`,
      )).orderBy(sql`length(${s.rooms.number})`, asc(s.rooms.number));
  });

  // ---------------------------------------------------------------- List / detail
  app.get("/reservations", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ view: z.enum(["arrivals", "inhouse", "departures", "upcoming", "all"]).default("arrivals"), q: z.string().trim().optional() }).parse(req.query);
    const bd = await today(auth);
    const r = s.reservations;
    const filters = {
      arrivals: and(eq(r.status, "confirmed"), lte(r.arrivalDate, bd)),
      inhouse: eq(r.status, "checked_in"),
      departures: and(eq(r.status, "checked_in"), lte(r.departureDate, bd)),
      upcoming: and(eq(r.status, "confirmed"), gt(r.arrivalDate, bd)),
      all: sql`true`,
    };
    const search = q.q ? or(
      ilike(r.confirmationNumber, `%${q.q}%`), ilike(s.guests.lastName, `%${q.q}%`), ilike(s.guests.firstName, `%${q.q}%`),
      ilike(sql`${s.guests.firstName} || ' ' || ${s.guests.lastName}`, `%${q.q}%`), ilike(s.guests.phone, `%${q.q}%`),
    ) : sql`true`;
    const rows = await db.select({
      id: r.id, confirmationNumber: r.confirmationNumber, status: r.status, arrivalDate: r.arrivalDate, departureDate: r.departureDate,
      adults: r.adults, children: r.children, channel: r.channel,
      guestName: sql<string>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`, guestPhone: s.guests.phone,
      roomNumber: s.rooms.number, roomTypeCode: s.roomTypes.code, isTest: r.isTest,
    }).from(r)
      .innerJoin(s.guests, eq(s.guests.id, r.primaryGuestId))
      .leftJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .leftJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .where(and(eq(r.propertyId, auth.propertyId), filters[q.view], search, sql`${r.integrationEnvironment} is distinct from 'mock_removed'`))
      .orderBy(q.view === "all" ? desc(r.arrivalDate) : asc(r.arrivalDate), asc(s.guests.lastName))
      .limit(200);
    return { businessDate: bd, rows };
  });

  app.get("/reservations/:id", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
    if (!res) throw new HttpError(404, "Reservation not found");
    const [guest] = await db.select().from(s.guests).where(eq(s.guests.id, res.primaryGuestId));
    const rooms = await db.select({
      id: s.reservationRooms.id, state: s.reservationRooms.state, startDate: s.reservationRooms.startDate, endDate: s.reservationRooms.endDate,
      roomTypeId: s.reservationRooms.roomTypeId, roomTypeCode: s.roomTypes.code, roomTypeName: s.roomTypes.name,
      ratePlanId: s.reservationRooms.ratePlanId, ratePlanCode: s.ratePlans.code, ratePlanName: s.ratePlans.name,
      roomId: s.reservationRooms.roomId, roomNumber: s.rooms.number, housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus,
    }).from(s.reservationRooms)
      .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .innerJoin(s.ratePlans, eq(s.ratePlans.id, s.reservationRooms.ratePlanId))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .where(eq(s.reservationRooms.reservationId, id)).orderBy(asc(s.reservationRooms.createdAt));
    const rates = rooms.length ? await db.select().from(s.reservationNightlyRates)
      .where(inArray(s.reservationNightlyRates.reservationRoomId, rooms.map((r) => r.id))).orderBy(asc(s.reservationNightlyRates.stayDate)) : [];
    const events = await db.select({ ...eventCols, by: s.users.displayName }).from(s.reservationEvents)
      .leftJoin(s.users, eq(s.users.id, s.reservationEvents.actorUserId))
      .where(eq(s.reservationEvents.reservationId, id)).orderBy(desc(s.reservationEvents.createdAt));
    const otherNames = await db.select({ firstName: s.guests.firstName, lastName: s.guests.lastName }).from(s.reservationOccupants)
      .innerJoin(s.guests, eq(s.guests.id, s.reservationOccupants.guestId))
      .where(and(eq(s.reservationOccupants.reservationId, id), ne(s.reservationOccupants.role, "primary")));
    const liveRates = rates.filter((r) => rooms.find((x) => x.id === r.reservationRoomId && x.state !== "cancelled"))
      .filter((r) => r.stayDate >= res.arrivalDate && r.stayDate < res.departureDate);
    const nights = await withTax(db, auth.propertyId, liveRates.map((r) => ({ date: r.stayDate, rateCents: r.amountCents })), 0, res);
    return { reservation: res, guest, rooms, nights, totals: totals(nights), events, otherNames, businessDate: await today(auth), confidentialRate: liveRates.some((r) => r.isConfidential) };
  });

  // ---------------------------------------------------------------- Create
  app.post("/reservations", { preHandler: can("reservation.create") }, async (req) => {
    const auth = requireAuth(req);
    const b = CreateBody.parse(req.body);
    const res = await createReservation(db, auth, await today(auth), b, req);
    await runAutomations(ctx, auth.propertyId, "reservation.created", {
      guest: [b.guest?.firstName, b.guest?.lastName].filter(Boolean).join(" ") || null,
      confirmation: res.confirmationNumber ?? null, reservationId: res.id ?? null,
    });
    return res;
  });

  // ---------------------------------------------------------------- Edit details (guest + reservation fields)
  app.patch("/reservations/:id", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = PatchBody.parse(req.body);
    return updateReservationDetails(db, auth, id, b, req);
  });

  // ---------------------------------------------------------------- Actions
  app.post("/reservations/:id/assign-room", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { roomId } = z.object({ roomId: z.uuid().nullable() }).parse(req.body);
    return db.transaction(async (tx) => {
      const { res } = await lockRes(tx, auth, id);
      if (res.status !== "confirmed") throw new HttpError(409, "Use Move for guests already checked in");
      await assignRoom(tx, auth, id, roomId, req);
      return { ok: true };
    });
  });

  /**
   * Pre-assign rooms: for each upcoming reservation without a room, the free
   * rooms of its type and a suggestion. Suggestions never give one room to two
   * stays that overlap; clean rooms go first for today's arrivals.
   */
  app.post("/reservations/pre-assign/plan", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { reservationIds } = z.object({ reservationIds: z.array(z.uuid()).min(1).max(1000) }).parse(req.body);
    const bd = await today(auth);
    const todo = await db.select({
      id: s.reservations.id, confirmationNumber: s.reservations.confirmationNumber, legacyConfirmation: s.reservations.legacyConfirmation,
      arrivalDate: s.reservations.arrivalDate, departureDate: s.reservations.departureDate,
      guestName: sql<string>`${s.guests.lastName} || ', ' || ${s.guests.firstName}`,
      roomTypeId: s.reservationRooms.roomTypeId, roomTypeCode: s.roomTypes.code,
    }).from(s.reservations)
      .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .innerJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, s.reservations.id), eq(s.reservationRooms.state, "active")))
      .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), inArray(s.reservations.id, reservationIds),
        eq(s.reservations.status, "confirmed"), isNull(s.reservationRooms.roomId), gte(s.reservations.departureDate, bd)))
      .orderBy(asc(s.reservations.arrivalDate), desc(s.reservations.departureDate), asc(s.guests.lastName));
    if (!todo.length) return { rows: [] };

    const from = todo.reduce((a, t) => (t.arrivalDate < a ? t.arrivalDate : a), todo[0]!.arrivalDate);
    const to = todo.reduce((a, t) => (t.departureDate > a ? t.departureDate : a), todo[0]!.departureDate);
    const rooms = await db.select().from(s.rooms).where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)))
      .orderBy(sql`length(${s.rooms.number})`, asc(s.rooms.number));
    const busy = await db.select({ roomId: s.reservationRooms.roomId, start: s.reservationRooms.startDate, end: s.reservationRooms.endDate }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservationRooms.state, "active"), sql`${s.reservationRooms.roomId} is not null`,
        sql`${s.reservationRooms.startDate} < ${to}`, sql`${s.reservationRooms.endDate} > ${from}`));
    const blocks = await db.select({ roomId: s.roomBlocks.roomId, start: s.roomBlocks.startDate, end: s.roomBlocks.endDate }).from(s.roomBlocks)
      .where(and(eq(s.roomBlocks.propertyId, auth.propertyId), isNull(s.roomBlocks.releasedAt), sql`${s.roomBlocks.startDate} < ${to}`, sql`${s.roomBlocks.endDate} > ${from}`));

    const taken = [...busy, ...blocks].map((b) => ({ roomId: b.roomId!, start: b.start, end: b.end }));
    const clash = (roomId: string, a: string, d: string, list: typeof taken) => list.some((b) => b.roomId === roomId && b.start < d && b.end > a);
    const hkRank: Record<string, number> = { inspected: 0, clean: 1, in_progress: 2, dirty: 3 };
    const planned: typeof taken = [];
    const rows = todo.map((t) => {
      const arrivesToday = t.arrivalDate <= bd;
      let candidates = rooms.filter((r) => r.roomTypeId === t.roomTypeId && !clash(r.id, t.arrivalDate, t.departureDate, taken)
        && (!arrivesToday || r.serviceStatus === "in_service"));
      if (arrivesToday) candidates = [...candidates].sort((a, b) => (hkRank[a.housekeepingStatus] ?? 9) - (hkRank[b.housekeepingStatus] ?? 9));
      const pick = candidates.find((r) => !clash(r.id, t.arrivalDate, t.departureDate, planned));
      if (pick) planned.push({ roomId: pick.id, start: t.arrivalDate, end: t.departureDate });
      return {
        ...t, suggestedRoomId: pick?.id ?? null,
        candidates: candidates.map((r) => ({ id: r.id, number: r.number, housekeepingStatus: r.housekeepingStatus, serviceStatus: r.serviceStatus })),
      };
    });
    return { rows };
  });

  /** Assigns many rooms; each one on its own, so one clash doesn't stop the rest. */
  app.post("/reservations/pre-assign", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { assignments } = z.object({ assignments: z.array(z.object({ reservationId: z.uuid(), roomId: z.uuid() })).min(1).max(1000) }).parse(req.body);
    const results: { reservationId: string; ok: boolean; error?: string }[] = [];
    for (const a of assignments) {
      try {
        await db.transaction(async (tx) => {
          const { res, room } = await lockRes(tx, auth, a.reservationId);
          if (res.status !== "confirmed") throw new HttpError(409, `It's ${res.status.replace("_", " ")} now`);
          if (room.roomId) throw new HttpError(409, `It already has room ${room.roomNumber}`);
          await assignRoom(tx, auth, a.reservationId, a.roomId, req);
        });
        results.push({ reservationId: a.reservationId, ok: true });
      } catch (e: any) {
        results.push({ reservationId: a.reservationId, ok: false, error: e instanceof HttpError ? e.message : pgCode(e) === "23P01" ? "That room is already booked on some of those nights" : String(e?.message ?? e) });
      }
    }
    return { assigned: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  });

  app.post("/reservations/:id/check-in", { preHandler: can("reservation.checkin") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { allowDirty, dnrAcknowledged } = z.object({ allowDirty: z.boolean().optional(), dnrAcknowledged: z.boolean().optional() }).parse(req.body ?? {});
    const bd = await today(auth);
    {
      const [r] = await db.select({ g: s.guests }).from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
        .where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
      if (r?.g.isDoNotRent) throw new HttpError(409, `${r.g.firstName} ${r.g.lastName} is on the do-not-rent list${r.g.doNotRentReason ? `: ${r.g.doNotRentReason}` : ""}.`, { dnrMatches: [{ guestId: r.g.id, name: `${r.g.firstName} ${r.g.lastName}`, reason: r.g.doNotRentReason, matchedOn: ["this profile"], strength: "strong" }], canOverride: false });
      if (r) await assertNoDnr(db, auth.propertyId, r.g, r.g.id, !!dnrAcknowledged, auth.permissions);
    }
    if ((await interfaceConfig(db, auth.propertyId, "id_scan")).settings.requireIdAtCheckIn) {
      const [r] = await db.select({ g: s.reservations.primaryGuestId }).from(s.reservations).where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
      const [ident] = r ? await db.select({ id: s.guestIdentifications.id }).from(s.guestIdentifications)
        .where(and(eq(s.guestIdentifications.guestId, r.g), sql`${s.guestIdentifications.verifiedAt} is not null`)).limit(1) : [];
      // Expired or under-age IDs were already stopped at approval unless a manager accepted them.
      if (r && !ident) throw new HttpError(409, "The hotel requires an ID at check-in. Use Scan ID and approve it first.");
    }
    return db.transaction(async (tx) => { await checkIn(tx, auth, id, bd, !!allowDirty, req); return { ok: true }; });
  });

  /** Mistake fix: only on the same business day as the check-in. */
  app.post("/reservations/:id/undo-check-in", { preHandler: can("reservation.checkin") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const bd = await today(auth);
    return db.transaction(async (tx) => {
      const { res } = await lockRes(tx, auth, id);
      if (res.status !== "checked_in") throw new HttpError(409, "The guest isn't checked in");
      if (res.arrivalDate !== bd) throw new HttpError(409, "Check-in can only be undone on the day it happened");
      await tx.update(s.reservations).set({ status: "confirmed", checkedInAt: null, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      await event(tx, id, auth, "check_in_undone", "checked_in", "confirmed", {});
      await writeAudit(tx, audit(auth, req, "reservation.check_in_undone", id, { confirmationNumber: res.confirmationNumber }));
      return { ok: true };
    });
  });

  /**
   * 1) post any unposted nights and apply the deposit to the balance,
   * 2) the folio must be exactly $0, 3) return the rest of the deposit
   * (if the hotel's policy says after checkout), 4) close everything.
   */
  /** What the guest owes at check-out right now (nothing is posted). */
  app.get("/reservations/:id/checkout-preview", { preHandler: can("reservation.checkout") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    return checkoutPreview(db, auth.propertyId, id, await today(auth));
  });

  app.post("/reservations/:id/check-out", { preHandler: can("reservation.checkout") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const bd = await today(auth);
    const actor = { propertyId: auth.propertyId, userId: auth.user.id, stationId: stationOf(req) };

    const prep = await db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "checked_in") throw new HttpError(409, "Only checked-in guests can be checked out");
      const newDeparture = checkoutUpTo(res.departureDate, room.startDate, bd);
      await postNights(tx, actor, id, newDeparture, bd, null);
      const folio = await getOrCreateFolio(tx, auth.propertyId, id);
      await applyDepositToFolio(tx, actor, id, folio.id, bd);
      const [prop] = await tx.select({ policy: s.properties.depositReturnPolicy }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
      return { folio, policy: prop!.policy };
    });

    // Authorize-only deposit: charge just what's owed from the card hold.
    const cap = await captureDepositHold(db, ctx.processor, actor, id, prep.folio.id, bd);
    if (cap && cap.status === "declined") throw new HttpError(402, "The deposit card was declined. Take another payment.");
    const balance = await folioBalance(db, prep.folio.id);
    if (balance > 0) throw new HttpError(409, `Balance due: $${(balance / 100).toFixed(2)}. Take a payment before checking out.`);
    if (balance < 0) throw new HttpError(409, `The guest has a credit of $${(-balance / 100).toFixed(2)}. Refund it before checking out.`);

    if (prep.policy === "after_checkout") {
      await returnDepositNow(db, ctx.processor, actor, id, `depret-checkout:${id}`, bd,
        async () => {
          const shift = await openShiftFor(db, auth.propertyId, auth.user.id);
          if (!shift) throw new HttpError(409, "The deposit was paid in cash. Open your cash drawer to give it back.");
          return shift;
        },
        (tx, amountCents, method) => writeAudit(tx, audit(auth, req, "deposit.returned", id, { amountCents, method, at: "checkout" })));
    }

    const done = await db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "checked_in") throw new HttpError(409, "Only checked-in guests can be checked out");
      if ((await folioBalance(tx, prep.folio.id)) !== 0) throw new HttpError(409, "The balance changed. Refresh and try again.");
      await tx.update(s.folios).set({ status: "closed", closedAt: new Date() }).where(eq(s.folios.id, prep.folio.id));
      // Early departure: give back the nights not used.
      const newDeparture = maxDate(bd, addDays(room.startDate, 1));
      if (newDeparture < res.departureDate) {
        await adjustInventory(tx, auth.propertyId, room.roomTypeId, newDeparture, res.departureDate, -1);
        await tx.update(s.reservationRooms).set({ endDate: newDeparture }).where(eq(s.reservationRooms.id, room.id));
      }
      await tx.update(s.reservations).set({
        status: "checked_out", checkedOutAt: new Date(), departureDate: newDeparture < res.departureDate ? newDeparture : res.departureDate,
        version: res.version + 1, updatedAt: new Date(),
      }).where(eq(s.reservations.id, id));
      if (room.roomId) await setRoomDirty(tx, auth, room.roomId, `Checkout ${res.confirmationNumber}`);
      await event(tx, id, auth, "checked_out", "checked_in", "checked_out", { businessDate: bd, ...(newDeparture < res.departureDate ? { earlyFrom: res.departureDate, to: newDeparture } : {}) });
      await writeAudit(tx, audit(auth, req, "reservation.checked_out", id, { confirmationNumber: res.confirmationNumber }));
      return { ok: true, confirmationNumber: res.confirmationNumber, roomId: room.roomId };
    });
    await runAutomations(ctx, auth.propertyId, "reservation.checked_out", { confirmation: done.confirmationNumber, reservationId: id, roomId: done.roomId ?? null });
    return { ok: true };
  });

  app.post("/reservations/:id/cancel", { preHandler: can("reservation.cancel") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(1, "give a reason").max(500) }).parse(req.body);
    return cancelReservation(db, auth, id, reason, req);
  });

  app.post("/reservations/:id/no-show", { preHandler: can("reservation.no_show") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const bd = await today(auth);
    return db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "confirmed") throw new HttpError(409, "Only confirmed reservations can be no-shows");
      if (res.arrivalDate > bd) throw new HttpError(409, "The guest isn't due yet");
      await release(tx, auth, room);
      await tx.update(s.reservations).set({ status: "no_show", version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      await event(tx, id, auth, "no_show", "confirmed", "no_show", {});
      await writeAudit(tx, audit(auth, req, "reservation.no_show", id, { confirmationNumber: res.confirmationNumber }));
      return { ok: true };
    });
  });

  /**
   * Brings a booking back:
   * - cancelled / no-show → reserved, same dates and rates, nights taken back
   *   from inventory; keeps its room if that room is still free.
   * - checked out → in house again, only on the day of check-out (before the
   *   night audit); the folio reopens.
   */
  app.post("/reservations/:id/reinstate", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const bd = await today(auth);
    return db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id, { allowNoRoom: true });

      if (res.status === "checked_out") {
        if (!auth.permissions.has("reservation.checkout")) throw new HttpError(403, "You don't have permission to undo a check-out");
        const [out] = await tx.select({ details: s.reservationEvents.details }).from(s.reservationEvents)
          .where(and(eq(s.reservationEvents.reservationId, id), eq(s.reservationEvents.eventType, "checked_out")))
          .orderBy(desc(s.reservationEvents.createdAt)).limit(1);
        if (!room || (out?.details as any)?.businessDate !== bd) throw new HttpError(409, "A check-out can only be undone on the day it happened, before the night audit");
        if (room.roomId) {
          const [other] = await tx.select({ conf: s.reservations.confirmationNumber }).from(s.reservationRooms)
            .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
            .where(and(eq(s.reservationRooms.roomId, room.roomId), eq(s.reservationRooms.state, "active"),
              eq(s.reservations.status, "checked_in"), ne(s.reservations.id, id)));
          if (other) throw new HttpError(409, `Room ${room.roomNumber} already has another guest checked in (${other.conf})`);
        }
        await tx.update(s.folios).set({ status: "open", closedAt: null }).where(and(eq(s.folios.reservationId, id), eq(s.folios.status, "closed")));
        await tx.update(s.reservations).set({ status: "checked_in", checkedOutAt: null, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
        await event(tx, id, auth, "reinstated", "checked_out", "checked_in", { room: room.roomNumber });
        await writeAudit(tx, audit(auth, req, "reservation.reinstated", id, { confirmationNumber: res.confirmationNumber, from: "checked_out" }));
        return { ok: true, status: "checked_in", roomKept: true };
      }

      if (res.status !== "cancelled" && res.status !== "no_show") throw new HttpError(409, `Only cancelled, no-show or checked-out reservations can be reinstated`);
      if (!auth.permissions.has("reservation.cancel") && !auth.permissions.has("reservation.no_show")) throw new HttpError(403, "You don't have permission to reinstate reservations");
      if (res.arrivalDate < bd) throw new HttpError(409, `Arrival (${res.arrivalDate}) has passed. Use Copy reservation to book it again with new dates.`);
      const [old] = await tx.select().from(s.reservationRooms)
        .where(and(eq(s.reservationRooms.reservationId, id), eq(s.reservationRooms.state, "cancelled")))
        .orderBy(desc(s.reservationRooms.startDate)).limit(1);
      if (!old) throw new HttpError(409, "The original booking details weren't found");

      await adjustInventory(tx, auth.propertyId, old.roomTypeId, old.startDate, old.endDate, 1, { groupBlockId: res.groupBlockId });
      // Keep the room only if nobody else has it (or it isn't blocked) on those nights.
      let roomKept = !!old.roomId;
      if (old.roomId) {
        const [busy] = await tx.select({ id: s.reservationRooms.id }).from(s.reservationRooms)
          .where(and(eq(s.reservationRooms.roomId, old.roomId), eq(s.reservationRooms.state, "active"),
            sql`${s.reservationRooms.startDate} < ${old.endDate}`, sql`${s.reservationRooms.endDate} > ${old.startDate}`)).limit(1);
        const [blocked] = await tx.select({ id: s.roomBlocks.id }).from(s.roomBlocks)
          .where(and(eq(s.roomBlocks.roomId, old.roomId), isNull(s.roomBlocks.releasedAt),
            sql`${s.roomBlocks.startDate} < ${old.endDate}`, sql`${s.roomBlocks.endDate} > ${old.startDate}`)).limit(1);
        roomKept = !busy && !blocked;
      }
      await tx.update(s.reservationRooms).set({ state: "active", ...(roomKept ? {} : { roomId: null }) }).where(eq(s.reservationRooms.id, old.id));
      await tx.update(s.reservations).set({ status: "confirmed", cancelledAt: null, cancellationReason: null, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      const [r] = old.roomId ? await tx.select({ number: s.rooms.number }).from(s.rooms).where(eq(s.rooms.id, old.roomId)) : [];
      await event(tx, id, auth, "reinstated", res.status, "confirmed", { previousReason: res.cancellationReason, room: roomKept ? r?.number : null, roomLost: !roomKept && old.roomId ? r?.number : null });
      await writeAudit(tx, audit(auth, req, "reservation.reinstated", id, { confirmationNumber: res.confirmationNumber, from: res.status }));
      return { ok: true, status: "confirmed", roomKept, room: r?.number ?? null };
    });
  });

  app.post("/reservations/:id/notes", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
    return db.transaction(async (tx) => {
      await lockRes(tx, auth, id, { allowNoRoom: true });
      await event(tx, id, auth, "staff_note", null, null, { text });
      return { ok: true };
    });
  });

  /**
   * Extend, shorten, or (before arrival) move the dates. When the rate was
   * picked automatically, the length-of-stay rule re-picks the rate code and
   * re-prices the nights that haven't happened yet.
   */
  app.post("/reservations/:id/change-dates", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ arrivalDate: IsoDate, departureDate: IsoDate }).parse(req.body);
    const bd = await today(auth);
    return changeReservationDates(db, auth, bd, id, b, req);
  });

  /**
   * Change the rate code and/or override. ratePlanId null = back to the
   * automatic length-of-stay rule. Re-prices nights from today on.
   */
  app.post("/reservations/:id/rate", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ ratePlanId: z.uuid().nullable(), rateOverrideCents: z.number().int().min(0).max(10_000_00).nullable() }).parse(req.body);
    return changeReservationRate(db, auth, await today(auth), id, b, req);
  });

  /**
   * Rates & Taxes tab: every night with its rate code, amount, tax and
   * flags, grouped into periods of identical nights (like a classic PMS).
   * Nights already charged are locked.
   */
  app.get("/reservations/:id/rate-periods", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
    if (!res) throw new HttpError(404, "Reservation not found");
    const bd = await today(auth);
    const rows = await db.select({ n: s.reservationNightlyRates, rrPlan: s.reservationRooms.ratePlanId, state: s.reservationRooms.state, room: s.rooms.number })
      .from(s.reservationNightlyRates)
      .innerJoin(s.reservationRooms, eq(s.reservationRooms.id, s.reservationNightlyRates.reservationRoomId))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .where(and(eq(s.reservationRooms.reservationId, id), ne(s.reservationRooms.state, "cancelled"),
        gte(s.reservationNightlyRates.stayDate, res.arrivalDate), sql`${s.reservationNightlyRates.stayDate} < ${res.departureDate}`))
      .orderBy(asc(s.reservationNightlyRates.stayDate));
    const plans = await db.select({ id: s.ratePlans.id, code: s.ratePlans.code, name: s.ratePlans.name, isActive: s.ratePlans.isActive }).from(s.ratePlans).where(eq(s.ratePlans.propertyId, auth.propertyId));
    const posted = new Set((await db.select({ k: s.folioEntries.postingKey }).from(s.folioEntries)
      .innerJoin(s.folios, eq(s.folios.id, s.folioEntries.folioId))
      .where(and(eq(s.folios.reservationId, id), eq(s.folioEntries.kind, "room")))).map((x) => x.k));
    const nights = [];
    for (const r of rows) {
      const [t] = await withTax(db, auth.propertyId, [{ date: r.n.stayDate, rateCents: r.n.amountCents }], nightsBetween(res.arrivalDate, r.n.stayDate).length, res);
      const planId = r.n.ratePlanId ?? r.rrPlan;
      nights.push({
        date: r.n.stayDate, amountCents: r.n.amountCents, taxCents: t!.taxCents, exemptReason: t!.exemptReason,
        ratePlanId: planId, ratePlanCode: plans.find((p) => p.id === planId)?.code ?? "",
        complimentary: r.n.isComplimentary, override: r.n.isOverride, confidential: r.n.isConfidential,
        room: r.room, locked: posted.has(`room:${id}:${r.n.stayDate}`) || r.state !== "active" || (res.status === "checked_in" && r.n.stayDate < bd),
      });
    }
    // Consecutive nights that look the same become one period.
    const same = (a: any, b: any) => ["amountCents", "taxCents", "exemptReason", "ratePlanId", "complimentary", "override", "confidential", "room", "locked"].every((k) => a[k] === b[k]);
    const periods: any[] = [];
    for (const x of nights) {
      const last = periods.at(-1);
      if (last && same(last, x) && addDays(last.endDate, 1) === x.date) { last.endDate = x.date; last.nights++; }
      else periods.push({ ...x, startDate: x.date, endDate: x.date, nights: 1 });
    }
    return {
      businessDate: bd, arrivalDate: res.arrivalDate, departureDate: res.departureDate, status: res.status,
      taxExempt: res.taxExempt, taxExemptReason: res.taxExemptReason,
      plans: plans.filter((p) => p.isActive).map(({ id: pid, code, name }) => ({ id: pid, code, name })),
      periods: periods.map(({ date: _d, ...p }) => p),
      totals: { roomCents: nights.reduce((a, x) => a + x.amountCents, 0), taxCents: nights.reduce((a, x) => a + x.taxCents, 0) },
    };
  });

  /**
   * Auto-Fill Rates / edit a period: for each night from startDate through
   * endDate (inclusive) not charged yet, set the rate code (its price), a typed
   * amount, complimentary or confidential.
   */
  app.post("/reservations/:id/rate-periods", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      startDate: IsoDate, endDate: IsoDate,
      ratePlanId: z.uuid().optional(), amountCents: z.number().int().min(0).max(10_000_00).optional(),
      complimentary: z.boolean().optional(), confidential: z.boolean().optional(),
    }).refine((x) => x.ratePlanId || x.amountCents != null || x.complimentary !== undefined || x.confidential !== undefined, "nothing to change").parse(req.body);
    if (b.endDate < b.startDate) throw new HttpError(400, "End date is before start date");
    if ((b.amountCents != null || b.complimentary !== undefined) && !auth.permissions.has("rate.override")) throw new HttpError(403, "Only a manager can type in a rate or make nights complimentary");
    const bd = await today(auth);
    return db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "confirmed" && res.status !== "checked_in") throw new HttpError(409, `This reservation is ${res.status.replace("_", " ")}`);
      const folio = await getOrCreateFolio(tx, auth.propertyId, id);
      const posted = new Set((await tx.select({ k: s.folioEntries.postingKey }).from(s.folioEntries).where(and(eq(s.folioEntries.folioId, folio.id), eq(s.folioEntries.kind, "room")))).map((x) => x.k));
      const current = await tx.select().from(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id),
        gte(s.reservationNightlyRates.stayDate, b.startDate), lte(s.reservationNightlyRates.stayDate, b.endDate))).orderBy(asc(s.reservationNightlyRates.stayDate));
      const editable = current.filter((n) => !posted.has(`room:${id}:${n.stayDate}`) && !(res.status === "checked_in" && n.stayDate < bd));
      if (!editable.length) throw new HttpError(409, "No nights in those dates can change (already charged, or outside the stay)");

      const plan = b.ratePlanId ? (await tx.select().from(s.ratePlans).where(and(eq(s.ratePlans.id, b.ratePlanId), eq(s.ratePlans.propertyId, auth.propertyId), eq(s.ratePlans.isActive, true))))[0] : null;
      if (b.ratePlanId && !plan) throw new HttpError(400, "Unknown rate code");
      const planPrices = plan && b.amountCents == null ? await nightlyRates(tx, auth.propertyId, room.roomTypeId, editable.map((n) => n.stayDate), plan.id) : [];
      for (const n of editable) {
        const comp = b.complimentary ?? n.isComplimentary;
        const typed = b.amountCents != null;
        const amountCents = comp ? 0 : typed ? b.amountCents! : plan ? planPrices.find((p) => p.date === n.stayDate)!.rateCents
          : n.isComplimentary && b.complimentary === false ? (await nightlyRates(tx, auth.propertyId, room.roomTypeId, [n.stayDate], n.ratePlanId ?? room.ratePlanId))[0]!.rateCents : n.amountCents;
        await tx.update(s.reservationNightlyRates).set({
          amountCents, ratePlanId: plan?.id ?? n.ratePlanId, isComplimentary: comp,
          // Un-comping goes back to the rate code's price, so it's no longer an override.
          isOverride: comp || typed ? true : plan || (n.isComplimentary && b.complimentary === false) ? false : n.isOverride,
          isConfidential: b.confidential ?? n.isConfidential,
        }).where(eq(s.reservationNightlyRates.id, n.id));
      }
      // Hand-set nights must not be re-priced by the length-of-stay rule later.
      await tx.update(s.reservations).set({ ratePlanLocked: true, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      const change = { from: editable[0]!.stayDate, through: editable.at(-1)!.stayDate, nights: editable.length, rateCode: plan?.code ?? null, amountCents: b.amountCents ?? null, complimentary: b.complimentary ?? null, confidential: b.confidential ?? null };
      await event(tx, id, auth, "rates_changed", null, null, change);
      await writeAudit(tx, audit(auth, req, "reservation.rates_changed", id, change));
      return { ok: true, changed: editable.length, skipped: current.length - editable.length };
    });
  });

  /**
   * Move to another room, or (before check-in) just change the room type.
   * In-house guests keep their history in the old room.
   */
  app.post("/reservations/:id/move", { preHandler: can("reservation.move") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      roomId: z.uuid().optional(), roomTypeId: z.uuid().optional(),
      reason: z.string().trim().max(500).optional(), keepRate: z.boolean().default(true),
    }).refine((x) => x.roomId || x.roomTypeId, "pick a room or room type").parse(req.body);
    const bd = await today(auth);
    return moveReservation(db, auth, bd, id, b, req);
  });
};

// ---------------------------------------------------------------- Helpers

const eventCols = {
  id: s.reservationEvents.id, eventType: s.reservationEvents.eventType, fromStatus: s.reservationEvents.fromStatus,
  toStatus: s.reservationEvents.toStatus, details: s.reservationEvents.details, createdAt: s.reservationEvents.createdAt,
};

type ActiveRoom = typeof s.reservationRooms.$inferSelect & { roomNumber: string | null };

/** Locks the reservation and its active room row for the rest of the transaction. */
async function lockRes(tx: Db, auth: AuthContext, id: string): Promise<{ res: typeof s.reservations.$inferSelect; room: ActiveRoom }>;
async function lockRes(tx: Db, auth: AuthContext, id: string, o: { allowNoRoom: true }): Promise<{ res: typeof s.reservations.$inferSelect; room: ActiveRoom | null }>;
async function lockRes(tx: Db, auth: AuthContext, id: string, o?: { allowNoRoom: true }) {
  const [res] = await tx.select().from(s.reservations)
    .where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId))).for("update");
  if (!res) throw new HttpError(404, "Reservation not found");
  const [row] = await tx.select({ rr: s.reservationRooms, roomNumber: s.rooms.number }).from(s.reservationRooms)
    .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
    .where(and(eq(s.reservationRooms.reservationId, id), eq(s.reservationRooms.state, "active")))
    .for("update", { of: s.reservationRooms });
  if (!row && !o?.allowNoRoom) throw new HttpError(409, "This reservation has no active room");
  const room: ActiveRoom | null = row ? { ...row.rr, roomNumber: row.roomNumber } : null;
  return { res, room };
}

/**
 * Tax exempt is a manager decision and needs a reason. Returns whether the
 * request changes it (so it can be logged on its own).
 */
function checkExemption(auth: AuthContext, b: { taxExempt?: boolean | undefined; taxExemptReason?: string | null | undefined; taxExemptId?: string | null | undefined },
  current: { taxExempt: boolean; taxExemptReason: string | null; taxExemptId: string | null } | null) {
  const was = current ?? { taxExempt: false, taxExemptReason: null, taxExemptId: null };
  const on = b.taxExempt ?? was.taxExempt;
  const same = (x: string | null | undefined, y: string | null) => x === undefined || (x || null) === (y || null);
  const changed = (b.taxExempt !== undefined && b.taxExempt !== was.taxExempt)
    || (on && (!same(b.taxExemptReason, was.taxExemptReason) || !same(b.taxExemptId, was.taxExemptId)));
  if (!changed) return false;
  if (!auth.permissions.has("rate.override")) throw new HttpError(403, "Only a manager can change tax exempt");
  const reason = b.taxExemptReason !== undefined ? b.taxExemptReason : was.taxExemptReason;
  if (on && !reason?.trim()) throw new HttpError(400, "Give a reason for the tax exemption (e.g. government, non-profit)");
  return true;
}

/** "Next payment due" can't be after the departure date. */
function dueNotAfterDeparture(due: string | null | undefined, departure: string) {
  if (due && due > departure) throw new HttpError(400, `Next payment due can't be after the departure date (${departure}).`);
}

/** Maps request fields to reservation columns (only those present). */
function detailValues(b: { [K in keyof z.infer<typeof DetailFields>]?: z.infer<typeof DetailFields>[K] | undefined }) {
  const keys = ["adults", "children", "childrenUnder", "sourceCode", "marketCode", "guaranteeType", "paymentType", "billingReference",
    "nextPaymentDue", "eta", "travelAgent", "booker", "corporateName", "companyAccountId", "specialRequests", "comments",
    "hasNoVehicle", "licensePlate", "plateRegion", "vehicleDescription", "taxExempt", "taxExemptReason", "taxExemptId"] as const;
  const out: Partial<typeof s.reservations.$inferInsert> = {};
  for (const k of keys) if (b[k] !== undefined) (out as any)[k] = b[k];
  if (b.hasNoVehicle) Object.assign(out, { licensePlate: null, plateRegion: null, vehicleDescription: null });
  if (b.taxExempt === false) Object.assign(out, { taxExemptReason: null, taxExemptId: null });
  return out;
}

/** Creates the guest, or updates the given fields on an existing one. Returns the guest id. */
type GuestInput = { [K in keyof z.infer<typeof GuestFields>]?: z.infer<typeof GuestFields>[K] | undefined } & { id?: string | undefined };

async function upsertGuest(tx: Db, auth: AuthContext, g: GuestInput, defaultPaymentType: string | null | undefined) {
  const { id, idNumber, ...fields } = g;
  const values: Partial<typeof s.guests.$inferInsert> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) (values as any)[k] = v;
  if (idNumber !== undefined) values.idLast4 = last4(idNumber) ?? null;
  if (defaultPaymentType !== undefined) values.defaultPaymentType = defaultPaymentType;
  if (id) {
    const [existing] = await tx.select().from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
    if (!existing) throw new HttpError(400, "Guest not found");
    if (existing.isDoNotRent) throw new HttpError(409, `${existing.firstName} ${existing.lastName} is on the do-not-rent list${existing.doNotRentReason ? `: ${existing.doNotRentReason}` : ""}`);
    if (Object.keys(values).length) await tx.update(s.guests).set({ ...values, updatedAt: new Date() }).where(eq(s.guests.id, id));
    return id;
  }
  const [created] = await tx.insert(s.guests).values({ propertyId: auth.propertyId, firstName: fields.firstName!, lastName: fields.lastName!, ...values }).returning();
  return created!.id;
}

/** Other people staying: keeps matching names, removes the rest, adds new ones. */
async function setOtherNames(tx: Db, auth: AuthContext, reservationId: string, names: { firstName: string; lastName: string }[]) {
  const current = await tx.select({ occId: s.reservationOccupants.id, firstName: s.guests.firstName, lastName: s.guests.lastName })
    .from(s.reservationOccupants).innerJoin(s.guests, eq(s.guests.id, s.reservationOccupants.guestId))
    .where(and(eq(s.reservationOccupants.reservationId, reservationId), ne(s.reservationOccupants.role, "primary")));
  const key = (n: { firstName: string; lastName: string }) => `${n.firstName.toLowerCase()}|${n.lastName.toLowerCase()}`;
  const wanted = new Set(names.map(key));
  const have = new Set(current.map(key));
  const drop = current.filter((c) => !wanted.has(key(c))).map((c) => c.occId);
  if (drop.length) await tx.delete(s.reservationOccupants).where(inArray(s.reservationOccupants.id, drop));
  for (const n of names.filter((n) => !have.has(key(n)))) {
    const [g] = await tx.insert(s.guests).values({ propertyId: auth.propertyId, firstName: n.firstName, lastName: n.lastName }).returning();
    await tx.insert(s.reservationOccupants).values({ reservationId, guestId: g!.id, role: "occupant" });
  }
}

/** Pick-list values must exist in Settings → Lists. */
/** The company account, if it belongs to this hotel and is active. */
async function companyFor(tx: Db, propertyId: string, id: string | null | undefined) {
  if (!id) return null;
  const [c] = await tx.select().from(s.companyAccounts).where(and(eq(s.companyAccounts.id, id), eq(s.companyAccounts.propertyId, propertyId)));
  if (!c || !c.isActive) throw new HttpError(400, "Unknown company account");
  return c;
}

/** The group, if it belongs to this hotel, isn't cancelled and covers the stay. */
async function groupFor(tx: Db, propertyId: string, id: string | null | undefined, arrival: string, departure: string) {
  if (!id) return null;
  const [g] = await tx.select().from(s.groupBlocks).where(and(eq(s.groupBlocks.id, id), eq(s.groupBlocks.propertyId, propertyId)));
  if (!g) throw new HttpError(400, "Unknown group");
  if (g.status === "cancelled") throw new HttpError(409, `Group ${g.code} is cancelled`);
  if (arrival < g.startDate || departure > g.endDate) throw new HttpError(400, `Group ${g.code} runs ${g.startDate} to ${g.endDate}. Pick dates inside it.`);
  return g;
}

async function checkLookups(tx: Db, propertyId: string, r: Record<string, any>, g: Record<string, any>) {
  const checks: [string, unknown][] = [
    ["source", r.sourceCode], ["market", r.marketCode], ["hold_type", r.guaranteeType], ["payment_type", r.paymentType],
    ["vip", g.vipCode], ["phone_type", g.phoneType], ["opt_out_reason", g.optOutReason], ["id_type", g.idType],
  ];
  const needed = checks.filter(([, v]) => typeof v === "string" && v);
  if (!needed.length) return;
  const rows = await tx.select({ list: s.lookupValues.list, code: s.lookupValues.code }).from(s.lookupValues)
    .where(and(eq(s.lookupValues.propertyId, propertyId), inArray(s.lookupValues.list, needed.map(([l]) => l))));
  for (const [list, v] of needed) {
    if (!rows.some((r) => r.list === list && r.code === v)) throw new HttpError(400, `"${v}" isn't in the ${list.replace("_", " ")} list`);
  }
}

async function release(tx: Db, auth: AuthContext, room: ActiveRoom) {
  await adjustInventory(tx, auth.propertyId, room.roomTypeId, room.startDate, room.endDate, -1);
  await tx.update(s.reservationRooms).set({ state: "cancelled" }).where(eq(s.reservationRooms.id, room.id));
}

async function assignRoom(tx: Db, auth: AuthContext, reservationId: string, roomId: string | null, req: ReqMeta) {
  const { room } = await lockRes(tx, auth, reservationId);
  if (roomId) {
    const [target] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, roomId), eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)));
    if (!target) throw new HttpError(400, "Room not found");
    if (target.roomTypeId !== room.roomTypeId) throw new HttpError(400, `Room ${target.number} is a different room type. Change the room type first.`);
    try {
      await tx.update(s.reservationRooms).set({ roomId }).where(eq(s.reservationRooms.id, room.id));
    } catch (e) {
      if (pgCode(e) === "23P01") throw new HttpError(409, `Room ${target.number} is already booked on some of those nights`);
      throw e;
    }
    await event(tx, reservationId, auth, "room_assigned", null, null, { room: target.number, previous: room.roomNumber });
  } else {
    await tx.update(s.reservationRooms).set({ roomId: null }).where(eq(s.reservationRooms.id, room.id));
    await event(tx, reservationId, auth, "room_unassigned", null, null, { previous: room.roomNumber });
  }
  await writeAudit(tx, audit(auth, req, "reservation.room_assigned", reservationId, { roomId }));
}

async function checkIn(tx: Db, auth: AuthContext, id: string, bd: string, allowDirty: boolean, req: ReqMeta) {
  const { res, room } = await lockRes(tx, auth, id);
  if (res.status !== "confirmed") throw new HttpError(409, `Can't check in a reservation that is ${res.status.replace("_", " ")}`);
  if (res.arrivalDate !== bd) throw new HttpError(409, res.arrivalDate > bd ? `Arrival is ${res.arrivalDate}. Change the dates to check in early.` : `Arrival was ${res.arrivalDate}. Change the dates or mark as no-show.`);
  const [guest] = await tx.select().from(s.guests).where(eq(s.guests.id, res.primaryGuestId));
  if (guest?.isDoNotRent) throw new HttpError(409, "This guest is on the do-not-rent list");
  if (!room.roomId) throw new HttpError(409, "Assign a room first");
  const short = await checkInShortfall(tx, auth.propertyId, id);
  if (short) throw new HttpError(409, short.message, { paymentNeeded: short });
  const [r] = await tx.select().from(s.rooms).where(eq(s.rooms.id, room.roomId));
  if (r!.serviceStatus !== "in_service") throw new HttpError(409, `Room ${r!.number} is out of order. Move the guest to another room.`);
  if ((r!.housekeepingStatus === "dirty" || r!.housekeepingStatus === "in_progress") && !allowDirty) {
    throw new HttpError(409, `Room ${r!.number} isn't clean yet.`);
  }
  // Someone still checked in to this room?
  const [occupant] = await tx.select({ conf: s.reservations.confirmationNumber }).from(s.reservationRooms)
    .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
    .where(and(eq(s.reservationRooms.roomId, room.roomId), eq(s.reservationRooms.state, "active"), eq(s.reservations.status, "checked_in")));
  if (occupant) throw new HttpError(409, `Room ${r!.number} still has a checked-in guest (${occupant.conf}). Check them out first.`);

  await tx.update(s.reservations).set({ status: "checked_in", checkedInAt: new Date(), version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
  await event(tx, id, auth, "checked_in", "confirmed", "checked_in", { room: r!.number, allowDirty });
  await writeAudit(tx, audit(auth, req, "reservation.checked_in", id, { confirmationNumber: res.confirmationNumber, room: r!.number }));
}

const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/**
 * Owner's rule: no check-in until at least N% (default 50) of the first stay
 * period is paid. The period is arrival → next payment due (weekly/monthly
 * guests) or the whole stay. Charges already on the folio count too; money
 * already paid counts toward it. Returns null when it's paid enough.
 */
export async function checkInShortfall(tx: Db, propertyId: string, reservationId: string) {
  const { minPaymentPercent } = await adminSetting(tx, propertyId, "checkIn");
  if (!minPaymentPercent) return null;
  const [res] = await tx.select().from(s.reservations).where(eq(s.reservations.id, reservationId));
  if (!res) return null;
  const until = res.nextPaymentDue && res.nextPaymentDue > res.arrivalDate && res.nextPaymentDue < res.departureDate ? res.nextPaymentDue : res.departureDate;
  const nights = nightsBetween(res.arrivalDate, until);
  const known = await tx.select({ date: s.reservationNightlyRates.stayDate, cents: s.reservationNightlyRates.amountCents }).from(s.reservationNightlyRates)
    .innerJoin(s.reservationRooms, eq(s.reservationRooms.id, s.reservationNightlyRates.reservationRoomId))
    .where(and(eq(s.reservationRooms.reservationId, reservationId), eq(s.reservationRooms.state, "active")));
  const rateOn = new Map(known.map((k) => [k.date, k.cents]));
  const fallback = res.rateOverrideCents ?? known.at(-1)?.cents ?? 0;
  const quotes = await withTax(tx, propertyId, nights.map((date) => ({ date, rateCents: rateOn.get(date) ?? fallback })), 0, res);
  const periodCents = quotes.reduce((a, q) => a + q.rateCents + q.taxCents, 0);
  const [bal] = await tx.select({ c: sql<number>`coalesce(sum(${s.folioEntries.amountCents}), 0)::bigint` }).from(s.folioEntries)
    .innerJoin(s.folios, eq(s.folios.id, s.folioEntries.folioId)).where(eq(s.folios.reservationId, reservationId));
  const balanceCents = Number(bal?.c ?? 0); // + owes, − credit
  const requiredCents = Math.ceil((periodCents * minPaymentPercent) / 100);
  const neededCents = requiredCents + balanceCents;
  if (neededCents <= 0) return null;
  const what = until === res.departureDate ? `the stay (${nights.length} night${nights.length === 1 ? "" : "s"}, ${usd(periodCents)} with tax)` : `the stay until the next payment due date ${until} (${usd(periodCents)} with tax)`;
  return {
    neededCents, requiredCents, periodCents, percent: minPaymentPercent, paidCents: Math.max(0, -balanceCents), until,
    message: `Take at least ${usd(neededCents)} before check-in. The hotel requires ${minPaymentPercent}% of ${what} to be paid first.`,
  };
}

async function setRoomDirty(tx: Db, auth: AuthContext, roomId: string, reason: string) {
  await tx.update(s.rooms).set({ housekeepingStatus: "dirty", updatedAt: new Date() }).where(eq(s.rooms.id, roomId));
  await tx.insert(s.roomStatusHistory).values({ roomId, housekeepingStatus: "dirty", changedBy: auth.user.id, reason });
}

function event(tx: Db, reservationId: string, auth: AuthContext, eventType: string, from: string | null, to: string | null, details: object) {
  return tx.insert(s.reservationEvents).values({
    reservationId, eventType, fromStatus: from as any, toStatus: to as any, details: { ...details, ...(auth.origin ?? {}) }, actorUserId: auth.user.id,
  });
}

function audit(auth: AuthContext, req: ReqMeta, action: string, id: string, after: object) {
  return {
    propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "reservation", subjectId: id, after: { ...after, ...(auth.origin ?? {}) }, ipAddress: req.ip,
    ...(auth.origin ? { actorSystem: String(auth.origin.source ?? "integration") } : {}),
  };
}

/**
 * CRS modification: the prices SHR sold at, for nights not charged yet
 * (nights already posted to the folio never change).
 */
export async function applySoldNightlyRates(db: Db, auth: AuthContext, bd: string, id: string, nightly: Record<string, number>, req: ReqMeta) {
  return db.transaction(async (tx) => {
    const { res, room } = await lockRes(tx, auth, id);
    const posted = new Set((await tx.select({ k: s.folioEntries.postingKey }).from(s.folioEntries)
      .innerJoin(s.folios, eq(s.folios.id, s.folioEntries.folioId))
      .where(and(eq(s.folios.reservationId, id), eq(s.folioEntries.kind, "room")))).map((x) => x.k));
    const current = await tx.select().from(s.reservationNightlyRates).where(eq(s.reservationNightlyRates.reservationRoomId, room.id));
    const changed: { date: string; from: number; to: number }[] = [];
    for (const n of current) {
      const cents = nightly[n.stayDate];
      if (cents == null || cents === n.amountCents) continue;
      if (posted.has(`room:${id}:${n.stayDate}`) || (res.status === "checked_in" && n.stayDate < bd)) continue;
      await tx.update(s.reservationNightlyRates).set({ amountCents: cents, isOverride: true }).where(eq(s.reservationNightlyRates.id, n.id));
      changed.push({ date: n.stayDate, from: n.amountCents, to: cents });
    }
    if (changed.length) {
      await tx.update(s.reservations).set({ ratePlanLocked: true, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      await event(tx, id, auth, "rates_changed", null, null, { nights: changed });
      await writeAudit(tx, audit(auth, req, "reservation.rates_changed", id, { nights: changed }));
    }
    return { changed: changed.length };
  });
}

// ---------------------------------------------------------------- Services (front desk and SHR share these)

/**
 * New reservation or walk-in: availability, restrictions, do-not-rent,
 * pricing, inventory lock, change history. Used by the front desk and by the
 * SHR interface (which passes the prices it sold and its reference numbers).
 */
export async function createReservation(db: Db, auth: AuthContext, bd: string, b: CreateInput, req: ReqMeta, x: CreateExtras = {}) {
  const nights = nightsBetween(b.arrivalDate, b.departureDate);
  dueNotAfterDeparture(b.nextPaymentDue, b.departureDate);
  // Return guest on the do-not-rent list under another profile?
  const dnrMatches = await assertNoDnr(db, auth.propertyId, { ...b.guest, idLast4: b.guest.idNumber ? last4(b.guest.idNumber) : undefined }, b.guest.id ?? null, !!b.dnrAcknowledged, auth.permissions);
  if (!nights.length) throw new HttpError(400, "Departure must be after arrival");
  if (nights.length > MAX_NIGHTS) throw new HttpError(400, `Stays are limited to ${MAX_NIGHTS} nights`);
  if (b.arrivalDate < bd) throw new HttpError(400, `Arrival can't be before the business date (${bd})`);
  if (b.checkInNow && b.arrivalDate !== bd) throw new HttpError(400, "Only today's arrivals can be checked in now");
  if (b.checkInNow && !auth.permissions.has("reservation.checkin")) throw new HttpError(403, "You can't check guests in");
  if (b.checkInNow && (await interfaceConfig(db, auth.propertyId, "id_scan")).settings.requireIdAtCheckIn) {
    const [scan] = b.idScanId ? await db.select({ status: s.idScans.status }).from(s.idScans).where(and(eq(s.idScans.id, b.idScanId), eq(s.idScans.propertyId, auth.propertyId))) : [];
    if (!scan || scan.status === "rejected") throw new HttpError(409, "The hotel requires an ID at check-in. Scan the guest's ID first.");
  }
  if (b.rateOverrideCents != null && !auth.permissions.has("rate.override")) throw new HttpError(403, "You don't have permission to change the rate");
  if (!b.guest.id && (!b.guest.firstName || !b.guest.lastName)) throw new HttpError(400, "Enter the guest's first and last name");

  const [type] = await db.select().from(s.roomTypes).where(and(eq(s.roomTypes.id, b.roomTypeId), eq(s.roomTypes.propertyId, auth.propertyId)));
  if (!type || !type.isActive) throw new HttpError(400, "Unknown room type");
  if (b.adults + b.children > type.maxOccupancy) throw new HttpError(400, `${type.code} holds at most ${type.maxOccupancy} guests`);
  await checkLookups(db, auth.propertyId, b, b.guest);
  checkExemption(auth, b, null);

  const group = await groupFor(db, auth.propertyId, b.groupBlockId, b.arrivalDate, b.departureDate);
  const company = await companyFor(db, auth.propertyId, b.companyAccountId ?? group?.companyAccountId);
  const plans = await ratePlansWithPrices(db, auth.propertyId);
  // Rate: the one picked, else the group's, else the company's negotiated rate, else by length of stay.
  const fixedPlanId = b.ratePlanId ?? group?.ratePlanId ?? company?.ratePlanId ?? null;
  const plan = fixedPlanId ? plans.find((p) => p.id === fixedPlanId && p.isActive) : pickRatePlan(plans, nights.length, b.roomTypeId).plan;
  if (!plan) throw new HttpError(400, "Unknown rate code");
  const ownRates = b.rateOverrideCents != null
    ? nights.map((date) => ({ date, rateCents: b.rateOverrideCents! }))
    : await nightlyRates(db, auth.propertyId, b.roomTypeId, nights, plan.id);
  // Prices the CRS sold at; a night that differs from our own price is marked as an override.
  const rates = ownRates.map((r) => {
    const sold = x.nightly?.[r.date];
    return { ...r, rateCents: sold ?? r.rateCents, isOverride: sold != null && sold !== r.rateCents };
  });

  const problems = await restrictionProblems(db, auth.propertyId, b.roomTypeId, plan.id, b.arrivalDate, b.departureDate);
  if (problems.length && !b.overrideRestrictions) throw new HttpError(409, `Not sellable: ${problems.join("; ")}. A manager can override.`);
  if (problems.length && !auth.permissions.has("rate.override")) throw new HttpError(403, `Only a manager can override: ${problems.join("; ")}`);

  return db.transaction(async (tx) => {
    const guestId = await upsertGuest(tx, auth, b.guest, b.saveDefaultPayment ? b.paymentType ?? null : undefined);
    await adjustInventory(tx, auth.propertyId, b.roomTypeId, b.arrivalDate, b.departureDate, 1, { groupBlockId: group?.id ?? null });

    const [res] = await tx.insert(s.reservations).values({
      propertyId: auth.propertyId, confirmationNumber: newConfirmation(), status: "confirmed", primaryGuestId: guestId,
      arrivalDate: b.arrivalDate, departureDate: b.departureDate, channel: b.channel, createdBy: auth.user.id,
      ratePlanLocked: !!fixedPlanId, rateOverrideCents: b.rateOverrideCents ?? null,
      ...detailValues(b), ...(x.values ?? {}),
      ...(group ? { groupBlockId: group.id } : {}),
      ...(company ? { companyAccountId: company.id, corporateName: b.corporateName ?? company.name } : {}),
    }).returning();

    const [rr] = await tx.insert(s.reservationRooms).values({
      reservationId: res!.id, roomTypeId: b.roomTypeId, ratePlanId: plan.id, roomId: null,
      startDate: b.arrivalDate, endDate: b.departureDate,
    }).returning();
    await tx.insert(s.reservationNightlyRates).values(rates.map((r) => ({ reservationRoomId: rr!.id, stayDate: r.date, amountCents: r.rateCents, isOverride: r.isOverride })));
    await tx.insert(s.reservationOccupants).values({ reservationId: res!.id, guestId, role: "primary" });
    if (b.otherNames?.length) await setOtherNames(tx, auth, res!.id, b.otherNames);
    await event(tx, res!.id, auth, "created", null, "confirmed", {
      channel: b.channel, nights: nights.length, roomType: type.code, rateCode: plan.code, rateOverrideCents: b.rateOverrideCents ?? null,
      ...(problems.length ? { restrictionsOverridden: problems } : {}),
    });
    await writeAudit(tx, audit(auth, req, "reservation.created", res!.id, { confirmationNumber: res!.confirmationNumber, arrivalDate: b.arrivalDate, departureDate: b.departureDate, roomType: type.code, rateCode: plan.code, rateOverrideCents: b.rateOverrideCents ?? null }));

    if (b.roomId) await assignRoom(tx, auth, res!.id, b.roomId, req);
    // Walk-in: nothing is paid yet, so it's saved and checked in once the payment is taken.
    const short = b.checkInNow ? await checkInShortfall(tx, auth.propertyId, res!.id) : null;
    if (b.checkInNow && !short) await checkIn(tx, auth, res!.id, bd, false, req);
    return { id: res!.id, confirmationNumber: res!.confirmationNumber, ...(short ? { checkInPending: short } : {}), ...(dnrMatches.length ? { dnrMatches } : {}) };
  });
}

/** Guest and reservation fields that don't change dates, room or rate. */
export async function updateReservationDetails(db: Db, auth: AuthContext, id: string, b: z.output<typeof PatchBody>, req: ReqMeta) {
  if (b.guest && !auth.permissions.has("guest.edit")) throw new HttpError(403, "You can't edit guest profiles");
  return db.transaction(async (tx) => {
    const { res, room } = await lockRes(tx, auth, id, { allowNoRoom: true });
    if (res.status !== "confirmed" && res.status !== "checked_in") {
      const onlyNotes = Object.keys(b).every((k) => k === "comments" || k === "specialRequests");
      if (!onlyNotes) throw new HttpError(409, `This reservation is ${res.status.replace("_", " ")}; only comments can change.`);
    }
    dueNotAfterDeparture(b.nextPaymentDue, res.departureDate);
    const adults = b.adults ?? res.adults, children = b.children ?? res.children;
    if (room) {
      const [type] = await tx.select().from(s.roomTypes).where(eq(s.roomTypes.id, room.roomTypeId));
      if (adults + children > type!.maxOccupancy) throw new HttpError(400, `${type!.code} holds at most ${type!.maxOccupancy} guests`);
    }
    await checkLookups(tx, auth.propertyId, b, b.guest ?? {});
    if (b.companyAccountId) await companyFor(tx, auth.propertyId, b.companyAccountId);
    const exemptChanged = checkExemption(auth, b, res);
    if (b.guest) await upsertGuest(tx, auth, { ...b.guest, id: res.primaryGuestId }, b.saveDefaultPayment ? (b.paymentType ?? res.paymentType) : undefined);
    else if (b.saveDefaultPayment) await tx.update(s.guests).set({ defaultPaymentType: b.paymentType ?? res.paymentType }).where(eq(s.guests.id, res.primaryGuestId));
    const values = detailValues(b);
    if (Object.keys(values).length) await tx.update(s.reservations).set({ ...values, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
    if (b.otherNames) await setOtherNames(tx, auth, id, b.otherNames);
    const changed = Object.keys(values).concat(b.guest ? ["guest"] : [], b.otherNames ? ["otherNames"] : []);
    if (changed.length) {
      await event(tx, id, auth, "modified", null, null, { fields: changed });
      await writeAudit(tx, audit(auth, req, "reservation.modified", id, { fields: changed, ...values }));
    }
    if (exemptChanged) {
      const after = { taxExempt: values.taxExempt ?? res.taxExempt, reason: values.taxExemptReason ?? null, certificate: values.taxExemptId ?? null };
      await event(tx, id, auth, "tax_exempt_changed", null, null, after);
      await writeAudit(tx, { ...audit(auth, req, "reservation.tax_exempt_changed", id, after), before: { taxExempt: res.taxExempt, reason: res.taxExemptReason, certificate: res.taxExemptId } });
    }
    return { ok: true };
  });
}

/** Cancels (never deletes): releases the room nights back to inventory. */
export async function cancelReservation(db: Db, auth: AuthContext, id: string, reason: string, req: ReqMeta) {
  return db.transaction(async (tx) => {
    const { res, room } = await lockRes(tx, auth, id);
    if (res.status !== "confirmed" && res.status !== "tentative") throw new HttpError(409, `Can't cancel a reservation that is ${res.status.replace("_", " ")}`);
    await release(tx, auth, room);
    await tx.update(s.reservations).set({ status: "cancelled", cancelledAt: new Date(), cancellationReason: reason, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
    await event(tx, id, auth, "cancelled", res.status, "cancelled", { reason });
    await writeAudit(tx, audit(auth, req, "reservation.cancelled", id, { confirmationNumber: res.confirmationNumber, reason }));
    return { ok: true };
  });
}

export async function changeReservationDates(db: Db, auth: AuthContext, bd: string, id: string, b: { arrivalDate: string; departureDate: string }, req: ReqMeta) {
  return db.transaction(async (tx) => {
    const { res, room } = await lockRes(tx, auth, id);
    if (res.status !== "confirmed" && res.status !== "checked_in") throw new HttpError(409, `Can't change a reservation that is ${res.status.replace("_", " ")}`);
    if (res.status === "checked_in" && b.arrivalDate !== res.arrivalDate) throw new HttpError(409, "The guest is already here, so only the departure can change");
    if (res.status === "confirmed" && b.arrivalDate < bd) throw new HttpError(400, `Arrival can't be before the business date (${bd})`);
    if (res.status === "checked_in" && b.departureDate <= bd) throw new HttpError(400, "To leave today, use Check out");
    const newStart = res.status === "checked_in" ? room.startDate : b.arrivalDate;
    const nights = nightsBetween(b.arrivalDate, b.departureDate);
    if (!nights.length) throw new HttpError(400, "Departure must be after arrival");
    if (nights.length > MAX_NIGHTS) throw new HttpError(400, `Stays are limited to ${MAX_NIGHTS} nights`);

    const oldNights = new Set(nightsBetween(room.startDate, room.endDate));
    const newNights = nightsBetween(newStart, b.departureDate);
    const added = newNights.filter((n) => !oldNights.has(n));
    const removed = [...oldNights].filter((n) => !newNights.includes(n));

    for (const n of removed) await adjustInventory(tx, auth.propertyId, room.roomTypeId, n, addDays(n, 1), -1);
    for (const n of added) await adjustInventory(tx, auth.propertyId, room.roomTypeId, n, addDays(n, 1), 1, { groupBlockId: res.groupBlockId });

    try {
      await tx.update(s.reservationRooms).set({ startDate: newStart, endDate: b.departureDate }).where(eq(s.reservationRooms.id, room.id));
    } catch (e) {
      if (pgCode(e) === "23P01") throw new HttpError(409, `Room ${room.roomNumber} is booked by someone else on some of those nights. Move the guest to another room first.`);
      throw e;
    }
    if (removed.length) await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, removed)));

    // Which rate code applies now?
    let ratePlanId = room.ratePlanId;
    let rerated: string | null = null;
    if (!res.ratePlanLocked && res.rateOverrideCents == null) {
      const plans = await ratePlansWithPrices(tx, auth.propertyId);
      const picked = pickRatePlan(plans, nights.length, room.roomTypeId).plan;
      if (picked && picked.id !== room.ratePlanId) {
        ratePlanId = picked.id;
        rerated = picked.code;
        await tx.update(s.reservationRooms).set({ ratePlanId }).where(eq(s.reservationRooms.id, room.id));
      }
    }
    // Re-price: every future night if the rate code changed, otherwise only added nights.
    const firstRepriceable = res.status === "checked_in" ? bd : newStart;
    const toPrice = rerated ? newNights.filter((n) => n >= firstRepriceable) : added;
    if (toPrice.length) {
      await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, toPrice)));
      const priced = res.rateOverrideCents != null
        ? toPrice.map((d) => ({ date: d, rateCents: res.rateOverrideCents! }))
        : await nightlyRates(tx, auth.propertyId, room.roomTypeId, toPrice, ratePlanId);
      await tx.insert(s.reservationNightlyRates).values(priced.map((p) => ({ reservationRoomId: room.id, stayDate: p.date, amountCents: p.rateCents })));
    }

    // Shorter stay: "next payment due" can't stay past the new departure.
    const dueBack = res.nextPaymentDue && res.nextPaymentDue > b.departureDate ? { nextPaymentDue: b.departureDate } : {};
    await tx.update(s.reservations).set({ arrivalDate: b.arrivalDate, departureDate: b.departureDate, ...dueBack, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
    const kind = b.departureDate > res.departureDate && b.arrivalDate === res.arrivalDate ? "extended" : b.departureDate < res.departureDate && b.arrivalDate === res.arrivalDate ? "shortened" : "dates_changed";
    await event(tx, id, auth, kind, res.status, res.status, { from: [res.arrivalDate, res.departureDate], to: [b.arrivalDate, b.departureDate], rateCode: rerated });
    await writeAudit(tx, audit(auth, req, `reservation.${kind}`, id, { confirmationNumber: res.confirmationNumber, from: [res.arrivalDate, res.departureDate], to: [b.arrivalDate, b.departureDate], rateCode: rerated }));
    return { ok: true, rateCode: rerated };
  });
}

export async function changeReservationRate(db: Db, auth: AuthContext, bd: string, id: string, b: { ratePlanId: string | null; rateOverrideCents: number | null }, req: ReqMeta) {
  if (b.rateOverrideCents != null && !auth.permissions.has("rate.override")) throw new HttpError(403, "You don't have permission to change the rate");
  return db.transaction(async (tx) => {
    const { res, room } = await lockRes(tx, auth, id);
    if (res.status !== "confirmed" && res.status !== "checked_in") throw new HttpError(409, `Can't re-rate a reservation that is ${res.status.replace("_", " ")}`);
    const nights = nightsBetween(res.arrivalDate, res.departureDate);
    const plans = await ratePlansWithPrices(tx, auth.propertyId);
    const plan = b.ratePlanId ? plans.find((p) => p.id === b.ratePlanId && p.isActive) : pickRatePlan(plans, nights.length, room.roomTypeId).plan;
    if (!plan) throw new HttpError(400, "Unknown rate code");
    const toPrice = nightsBetween(res.status === "checked_in" ? maxDate(bd, room.startDate) : room.startDate, room.endDate);
    const priced = b.rateOverrideCents != null
      ? toPrice.map((d) => ({ date: d, rateCents: b.rateOverrideCents! }))
      : await nightlyRates(tx, auth.propertyId, room.roomTypeId, toPrice, plan.id);
    await tx.update(s.reservationRooms).set({ ratePlanId: plan.id }).where(eq(s.reservationRooms.id, room.id));
    if (toPrice.length) {
      await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, toPrice)));
      await tx.insert(s.reservationNightlyRates).values(priced.map((p) => ({ reservationRoomId: room.id, stayDate: p.date, amountCents: p.rateCents })));
    }
    await tx.update(s.reservations).set({ ratePlanLocked: !!b.ratePlanId, rateOverrideCents: b.rateOverrideCents, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
    await event(tx, id, auth, "rate_changed", null, null, { rateCode: plan.code, rateOverrideCents: b.rateOverrideCents, automatic: !b.ratePlanId });
    await writeAudit(tx, audit(auth, req, "reservation.rate_changed", id, { rateCode: plan.code, rateOverrideCents: b.rateOverrideCents }));
    return { ok: true, rateCode: plan.code };
  });
}

export async function moveReservation(db: Db, auth: AuthContext, bd: string, id: string, b: { roomId?: string | undefined; roomTypeId?: string | undefined; reason?: string | undefined; keepRate: boolean }, req: ReqMeta) {
  return db.transaction(async (tx) => {
    const { res, room } = await lockRes(tx, auth, id);
    if (res.status !== "confirmed" && res.status !== "checked_in") throw new HttpError(409, "Only upcoming or in-house guests can be moved");

    let target: typeof s.rooms.$inferSelect | null = null;
    if (b.roomId) {
      target = (await tx.select().from(s.rooms).where(and(eq(s.rooms.id, b.roomId), eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true))))[0] ?? null;
      if (!target) throw new HttpError(400, "Room not found");
      if (target.id === room.roomId) throw new HttpError(400, "That's the current room");
      if (res.status === "checked_in" && target.serviceStatus !== "in_service") throw new HttpError(409, `Room ${target.number} is out of order`);
    } else if (res.status === "checked_in") {
      throw new HttpError(400, "Pick a room to move an in-house guest");
    }
    const newTypeId = target?.roomTypeId ?? b.roomTypeId!;
    const [newType] = await tx.select().from(s.roomTypes).where(and(eq(s.roomTypes.id, newTypeId), eq(s.roomTypes.propertyId, auth.propertyId)));
    if (!newType) throw new HttpError(400, "Unknown room type");
    if (res.adults + res.children > newType.maxOccupancy) throw new HttpError(400, `${newType.code} holds at most ${newType.maxOccupancy} guests`);

    const moveFrom = res.status === "checked_in" ? maxDate(bd, room.startDate) : room.startDate;
    const typeChanges = newTypeId !== room.roomTypeId;
    if (typeChanges) {
      await adjustInventory(tx, auth.propertyId, room.roomTypeId, moveFrom, room.endDate, -1);
      await adjustInventory(tx, auth.propertyId, newTypeId, moveFrom, room.endDate, 1, { groupBlockId: res.groupBlockId });
    }

    const oldRates = await tx.select().from(s.reservationNightlyRates).where(eq(s.reservationNightlyRates.reservationRoomId, room.id));
    const movingNights = nightsBetween(moveFrom, room.endDate);
    const newRates = b.keepRate || !typeChanges
      ? movingNights.map((d) => ({ date: d, rateCents: oldRates.find((r) => r.stayDate === d)!.amountCents }))
      : res.rateOverrideCents != null
        ? movingNights.map((d) => ({ date: d, rateCents: res.rateOverrideCents! }))
        : await nightlyRates(tx, auth.propertyId, newTypeId, movingNights, room.ratePlanId);

    // Close the old row (or retire it if nothing was used), then open the new one.
    // The moved nights' prices now belong to the new row only.
    await tx.update(s.reservationRooms).set(moveFrom > room.startDate ? { endDate: moveFrom, state: "moved" } : { state: "moved" }).where(eq(s.reservationRooms.id, room.id));
    await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, movingNights)));
    let nr;
    try {
      [nr] = await tx.insert(s.reservationRooms).values({
        reservationId: id, roomTypeId: newTypeId, ratePlanId: room.ratePlanId, roomId: target?.id ?? null, startDate: moveFrom, endDate: room.endDate,
      }).returning();
    } catch (e) {
      if (pgCode(e) === "23P01") throw new HttpError(409, `Room ${target?.number} is booked on some of those nights`);
      throw e;
    }
    await tx.insert(s.reservationNightlyRates).values(newRates.map((r) => {
      // Kept rates keep their per-night settings (rate code, comp, override, confidential).
      const old = b.keepRate || !typeChanges ? oldRates.find((o) => o.stayDate === r.date) : undefined;
      return { reservationRoomId: nr!.id, stayDate: r.date, amountCents: r.rateCents,
        ...(old ? { ratePlanId: old.ratePlanId, isComplimentary: old.isComplimentary, isOverride: old.isOverride, isConfidential: old.isConfidential } : {}) };
    }));
    if (res.status === "checked_in" && room.roomId) await setRoomDirty(tx, auth, room.roomId, `Guest moved to ${target!.number}`);
    await tx.update(s.reservations).set({ version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
    const details = { from: room.roomNumber ?? "unassigned", to: target?.number ?? newType.code, reason: b.reason ?? null, keepRate: b.keepRate };
    await event(tx, id, auth, target ? "moved" : "room_type_changed", res.status, res.status, details);
    await writeAudit(tx, audit(auth, req, "reservation.moved", id, { confirmationNumber: res.confirmationNumber, ...details }));
    return { ok: true };
  });
}
