import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, ilike, inArray, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays, maxDate, nightsBetween } from "../domain/dates.js";
import { adjustInventory, availability, barPlanId, nightlyRates, totals, withTax } from "../domain/stay.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Id = z.object({ id: z.uuid() });
const MAX_NIGHTS = 365;

const NewGuest = z.object({
  firstName: z.string().trim().min(1), lastName: z.string().trim().min(1),
  email: z.string().trim().toLowerCase().pipe(z.email()).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
});

const CreateBody = z.object({
  guest: z.union([z.object({ id: z.uuid() }), NewGuest]),
  arrivalDate: IsoDate,
  departureDate: IsoDate,
  roomTypeId: z.uuid(),
  roomId: z.uuid().nullable().optional(),
  adults: z.number().int().min(1).max(12),
  children: z.number().int().min(0).max(12),
  channel: z.enum(["direct", "phone", "walk_in"]),
  rateOverrideCents: z.number().int().min(0).max(10_000_00).nullable().optional(),
  specialRequests: z.string().trim().max(2000).nullable().optional(),
  checkInNow: z.boolean().optional(),
});

const CONF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newConfirmation = () => "H" + [...randomBytes(7)].map((b) => CONF_ALPHABET[b % CONF_ALPHABET.length]).join("");

const pgCode = (e: any) => e?.cause?.code ?? e?.code;

export const reservationRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  const today = async (auth: AuthContext) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return businessDate(ctx, auth.propertyId, p!.tz);
  };

  // ---------------------------------------------------------------- Quote
  app.get("/availability", async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ arrival: IsoDate, departure: IsoDate }).parse(req.query);
    const nights = nightsBetween(q.arrival, q.departure);
    if (!nights.length) throw new HttpError(400, "Departure must be after arrival");
    if (nights.length > MAX_NIGHTS) throw new HttpError(400, `Stays are limited to ${MAX_NIGHTS} nights`);
    const plan = await barPlanId(db, auth.propertyId);
    const types = await availability(db, auth.propertyId, q.arrival, q.departure);
    return Promise.all(types.map(async (t) => {
      if (t.defaultRateCents == null) return { ...t, quote: null };
      const quote = await withTax(db, auth.propertyId, await nightlyRates(db, auth.propertyId, t.id, nights, plan));
      return { ...t, quote: { ...totals(quote), avgRateCents: Math.round(totals(quote).roomCents / nights.length) } };
    }));
  });

  /** Rooms of a type free for these dates (for assigning a room). */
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
      roomNumber: s.rooms.number, roomTypeCode: s.roomTypes.code,
    }).from(r)
      .innerJoin(s.guests, eq(s.guests.id, r.primaryGuestId))
      .leftJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .leftJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .where(and(eq(r.propertyId, auth.propertyId), filters[q.view], search))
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
      roomId: s.reservationRooms.roomId, roomNumber: s.rooms.number, housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus,
    }).from(s.reservationRooms)
      .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .where(eq(s.reservationRooms.reservationId, id)).orderBy(asc(s.reservationRooms.createdAt));
    const rates = rooms.length ? await db.select().from(s.reservationNightlyRates)
      .where(inArray(s.reservationNightlyRates.reservationRoomId, rooms.map((r) => r.id))).orderBy(asc(s.reservationNightlyRates.stayDate)) : [];
    const events = await db.select({ ...eventCols, by: s.users.displayName }).from(s.reservationEvents)
      .leftJoin(s.users, eq(s.users.id, s.reservationEvents.actorUserId))
      .where(eq(s.reservationEvents.reservationId, id)).orderBy(desc(s.reservationEvents.createdAt));
    const liveRates = rates.filter((r) => rooms.find((x) => x.id === r.reservationRoomId && x.state !== "cancelled"))
      .filter((r) => r.stayDate >= res.arrivalDate && r.stayDate < res.departureDate);
    const nights = await withTax(db, auth.propertyId, liveRates.map((r) => ({ date: r.stayDate, rateCents: r.amountCents })));
    return { reservation: res, guest, rooms, nights, totals: totals(nights), events, businessDate: await today(auth) };
  });

  // ---------------------------------------------------------------- Create
  app.post("/reservations", { preHandler: can("reservation.create") }, async (req) => {
    const auth = requireAuth(req);
    const b = CreateBody.parse(req.body);
    const bd = await today(auth);
    const nights = nightsBetween(b.arrivalDate, b.departureDate);
    if (!nights.length) throw new HttpError(400, "Departure must be after arrival");
    if (nights.length > MAX_NIGHTS) throw new HttpError(400, `Stays are limited to ${MAX_NIGHTS} nights`);
    if (b.arrivalDate < bd) throw new HttpError(400, `Arrival can't be before the business date (${bd})`);
    if (b.checkInNow && b.arrivalDate !== bd) throw new HttpError(400, "Only today's arrivals can be checked in now");
    if (b.checkInNow && !auth.permissions.has("reservation.checkin")) throw new HttpError(403, "You can't check guests in");
    if (b.rateOverrideCents != null && !auth.permissions.has("rate.override")) throw new HttpError(403, "You don't have permission to change the rate");

    const [type] = await db.select().from(s.roomTypes).where(and(eq(s.roomTypes.id, b.roomTypeId), eq(s.roomTypes.propertyId, auth.propertyId)));
    if (!type || !type.isActive) throw new HttpError(400, "Unknown room type");
    if (b.adults + b.children > type.maxOccupancy) throw new HttpError(400, `${type.code} holds at most ${type.maxOccupancy} guests`);

    const plan = await barPlanId(db, auth.propertyId);
    const rates = b.rateOverrideCents != null
      ? nights.map((date) => ({ date, rateCents: b.rateOverrideCents! }))
      : await nightlyRates(db, auth.propertyId, b.roomTypeId, nights, plan);

    return db.transaction(async (tx) => {
      // Guest: existing (not do-not-rent) or new.
      let guestId: string;
      if ("id" in b.guest) {
        const [g] = await tx.select().from(s.guests).where(and(eq(s.guests.id, b.guest.id), eq(s.guests.propertyId, auth.propertyId)));
        if (!g) throw new HttpError(400, "Guest not found");
        if (g.isDoNotRent) throw new HttpError(409, `${g.firstName} ${g.lastName} is on the do-not-rent list${g.doNotRentReason ? `: ${g.doNotRentReason}` : ""}`);
        guestId = g.id;
      } else {
        const [g] = await tx.insert(s.guests).values({ propertyId: auth.propertyId, ...b.guest, email: b.guest.email ?? null, phone: b.guest.phone ?? null }).returning();
        guestId = g!.id;
      }

      await adjustInventory(tx, auth.propertyId, b.roomTypeId, b.arrivalDate, b.departureDate, 1);

      const [res] = await tx.insert(s.reservations).values({
        propertyId: auth.propertyId, confirmationNumber: newConfirmation(), status: "confirmed", primaryGuestId: guestId,
        arrivalDate: b.arrivalDate, departureDate: b.departureDate, adults: b.adults, children: b.children,
        channel: b.channel, specialRequests: b.specialRequests ?? null, createdBy: auth.user.id,
      }).returning();

      const [rr] = await tx.insert(s.reservationRooms).values({
        reservationId: res!.id, roomTypeId: b.roomTypeId, ratePlanId: plan, roomId: null,
        startDate: b.arrivalDate, endDate: b.departureDate,
      }).returning();
      await tx.insert(s.reservationNightlyRates).values(rates.map((r) => ({ reservationRoomId: rr!.id, stayDate: r.date, amountCents: r.rateCents })));
      await tx.insert(s.reservationOccupants).values({ reservationId: res!.id, guestId, role: "primary" });
      await event(tx, res!.id, auth, "created", null, "confirmed", {
        channel: b.channel, nights: nights.length, roomType: type.code, rateOverrideCents: b.rateOverrideCents ?? null,
      });
      await writeAudit(tx, audit(auth, req, "reservation.created", res!.id, { confirmationNumber: res!.confirmationNumber, arrivalDate: b.arrivalDate, departureDate: b.departureDate, roomType: type.code, rateOverrideCents: b.rateOverrideCents ?? null }));

      if (b.roomId) await assignRoom(tx, auth, res!.id, b.roomId, req);
      if (b.checkInNow) await checkIn(tx, auth, res!.id, bd, false, req);
      return { id: res!.id, confirmationNumber: res!.confirmationNumber };
    });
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

  app.post("/reservations/:id/check-in", { preHandler: can("reservation.checkin") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { allowDirty } = z.object({ allowDirty: z.boolean().optional() }).parse(req.body ?? {});
    const bd = await today(auth);
    return db.transaction(async (tx) => { await checkIn(tx, auth, id, bd, !!allowDirty, req); return { ok: true }; });
  });

  app.post("/reservations/:id/check-out", { preHandler: can("reservation.checkout") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const bd = await today(auth);
    return db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "checked_in") throw new HttpError(409, "Only checked-in guests can be checked out");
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
      await event(tx, id, auth, "checked_out", "checked_in", "checked_out", newDeparture < res.departureDate ? { earlyFrom: res.departureDate, to: newDeparture } : {});
      await writeAudit(tx, audit(auth, req, "reservation.checked_out", id, { confirmationNumber: res.confirmationNumber }));
      return { ok: true };
    });
  });

  app.post("/reservations/:id/cancel", { preHandler: can("reservation.cancel") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(1, "give a reason").max(500) }).parse(req.body);
    return db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "confirmed" && res.status !== "tentative") throw new HttpError(409, `Can't cancel a reservation that is ${res.status.replace("_", " ")}`);
      await release(tx, auth, room);
      await tx.update(s.reservations).set({ status: "cancelled", cancelledAt: new Date(), cancellationReason: reason, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      await event(tx, id, auth, "cancelled", res.status, "cancelled", { reason });
      await writeAudit(tx, audit(auth, req, "reservation.cancelled", id, { confirmationNumber: res.confirmationNumber, reason }));
      return { ok: true };
    });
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

  /** Extend, shorten, or (before arrival) move the dates. */
  app.post("/reservations/:id/change-dates", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ arrivalDate: IsoDate, departureDate: IsoDate }).parse(req.body);
    const bd = await today(auth);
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
      for (const n of added) await adjustInventory(tx, auth.propertyId, room.roomTypeId, n, addDays(n, 1), 1);

      try {
        await tx.update(s.reservationRooms).set({ startDate: newStart, endDate: b.departureDate }).where(eq(s.reservationRooms.id, room.id));
      } catch (e) {
        if (pgCode(e) === "23P01") throw new HttpError(409, `Room ${room.roomNumber} is booked by someone else on some of those nights. Move the guest to another room first.`);
        throw e;
      }
      if (removed.length) await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, removed)));
      if (added.length) {
        const priced = await nightlyRates(tx, auth.propertyId, room.roomTypeId, added, room.ratePlanId);
        await tx.insert(s.reservationNightlyRates).values(priced.map((p) => ({ reservationRoomId: room.id, stayDate: p.date, amountCents: p.rateCents })));
      }
      await tx.update(s.reservations).set({ arrivalDate: b.arrivalDate, departureDate: b.departureDate, version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      const kind = b.departureDate > res.departureDate && b.arrivalDate === res.arrivalDate ? "extended" : b.departureDate < res.departureDate && b.arrivalDate === res.arrivalDate ? "shortened" : "dates_changed";
      await event(tx, id, auth, kind, res.status, res.status, { from: [res.arrivalDate, res.departureDate], to: [b.arrivalDate, b.departureDate] });
      await writeAudit(tx, audit(auth, req, `reservation.${kind}`, id, { confirmationNumber: res.confirmationNumber, from: [res.arrivalDate, res.departureDate], to: [b.arrivalDate, b.departureDate] }));
      return { ok: true };
    });
  });

  /** Move to another room (any type). In-house guests keep their history in the old room. */
  app.post("/reservations/:id/move", { preHandler: can("reservation.move") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ roomId: z.uuid(), reason: z.string().trim().max(500).optional(), keepRate: z.boolean().default(true) }).parse(req.body);
    const bd = await today(auth);
    return db.transaction(async (tx) => {
      const { res, room } = await lockRes(tx, auth, id);
      if (res.status !== "confirmed" && res.status !== "checked_in") throw new HttpError(409, "Only upcoming or in-house guests can be moved");
      const [target] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, b.roomId), eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)));
      if (!target) throw new HttpError(400, "Room not found");
      if (target.id === room.roomId) throw new HttpError(400, "That's the current room");
      if (res.status === "checked_in" && target.serviceStatus !== "in_service") throw new HttpError(409, `Room ${target.number} is out of order`);

      const moveFrom = res.status === "checked_in" ? maxDate(bd, room.startDate) : room.startDate;
      const typeChanges = target.roomTypeId !== room.roomTypeId;
      if (typeChanges) {
        await adjustInventory(tx, auth.propertyId, room.roomTypeId, moveFrom, room.endDate, -1);
        await adjustInventory(tx, auth.propertyId, target.roomTypeId, moveFrom, room.endDate, 1);
      }

      const oldRates = await tx.select().from(s.reservationNightlyRates).where(eq(s.reservationNightlyRates.reservationRoomId, room.id));
      const movingNights = nightsBetween(moveFrom, room.endDate);
      const newRates = b.keepRate || !typeChanges
        ? movingNights.map((d) => ({ date: d, rateCents: oldRates.find((r) => r.stayDate === d)!.amountCents }))
        : await nightlyRates(tx, auth.propertyId, target.roomTypeId, movingNights, room.ratePlanId);

      // Close the old row (or retire it if nothing was used), then open the new one.
      if (moveFrom > room.startDate) {
        await tx.update(s.reservationRooms).set({ endDate: moveFrom, state: "moved" }).where(eq(s.reservationRooms.id, room.id));
        await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, movingNights)));
      } else {
        await tx.update(s.reservationRooms).set({ state: "moved" }).where(eq(s.reservationRooms.id, room.id));
      }
      let nr;
      try {
        [nr] = await tx.insert(s.reservationRooms).values({
          reservationId: id, roomTypeId: target.roomTypeId, ratePlanId: room.ratePlanId, roomId: target.id, startDate: moveFrom, endDate: room.endDate,
        }).returning();
      } catch (e) {
        if (pgCode(e) === "23P01") throw new HttpError(409, `Room ${target.number} is booked on some of those nights`);
        throw e;
      }
      await tx.insert(s.reservationNightlyRates).values(newRates.map((r) => ({ reservationRoomId: nr!.id, stayDate: r.date, amountCents: r.rateCents })));
      if (res.status === "checked_in" && room.roomId) await setRoomDirty(tx, auth, room.roomId, `Guest moved to ${target.number}`);
      await tx.update(s.reservations).set({ version: res.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, id));
      await event(tx, id, auth, "moved", res.status, res.status, { from: room.roomNumber, to: target.number, reason: b.reason ?? null, keepRate: b.keepRate });
      await writeAudit(tx, audit(auth, req, "reservation.moved", id, { confirmationNumber: res.confirmationNumber, from: room.roomNumber, to: target.number }));
      return { ok: true };
    });
  });
};

// ---------------------------------------------------------------- Helpers

const eventCols = {
  id: s.reservationEvents.id, eventType: s.reservationEvents.eventType, fromStatus: s.reservationEvents.fromStatus,
  toStatus: s.reservationEvents.toStatus, details: s.reservationEvents.details, createdAt: s.reservationEvents.createdAt,
};

type ActiveRoom = typeof s.reservationRooms.$inferSelect & { roomNumber: string | null };

/** Locks the reservation and its active room row for the rest of the transaction. */
async function lockRes(tx: Db, auth: AuthContext, id: string) {
  const [res] = await tx.select().from(s.reservations)
    .where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId))).for("update");
  if (!res) throw new HttpError(404, "Reservation not found");
  const [row] = await tx.select({ rr: s.reservationRooms, roomNumber: s.rooms.number }).from(s.reservationRooms)
    .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
    .where(and(eq(s.reservationRooms.reservationId, id), eq(s.reservationRooms.state, "active")))
    .for("update", { of: s.reservationRooms });
  if (!row) throw new HttpError(409, "This reservation has no active room");
  const room: ActiveRoom = { ...row.rr, roomNumber: row.roomNumber };
  return { res, room };
}

async function release(tx: Db, auth: AuthContext, room: ActiveRoom) {
  await adjustInventory(tx, auth.propertyId, room.roomTypeId, room.startDate, room.endDate, -1);
  await tx.update(s.reservationRooms).set({ state: "cancelled" }).where(eq(s.reservationRooms.id, room.id));
}

async function assignRoom(tx: Db, auth: AuthContext, reservationId: string, roomId: string | null, req: FastifyRequest) {
  const { room } = await lockRes(tx, auth, reservationId);
  if (roomId) {
    const [target] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, roomId), eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)));
    if (!target) throw new HttpError(400, "Room not found");
    if (target.roomTypeId !== room.roomTypeId) throw new HttpError(400, `Room ${target.number} is a different room type. Use Move to change room type.`);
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

async function checkIn(tx: Db, auth: AuthContext, id: string, bd: string, allowDirty: boolean, req: FastifyRequest) {
  const { res, room } = await lockRes(tx, auth, id);
  if (res.status !== "confirmed") throw new HttpError(409, `Can't check in a reservation that is ${res.status.replace("_", " ")}`);
  if (res.arrivalDate !== bd) throw new HttpError(409, res.arrivalDate > bd ? `Arrival is ${res.arrivalDate}. Change the dates to check in early.` : `Arrival was ${res.arrivalDate}. Change the dates or mark as no-show.`);
  const [guest] = await tx.select().from(s.guests).where(eq(s.guests.id, res.primaryGuestId));
  if (guest?.isDoNotRent) throw new HttpError(409, "This guest is on the do-not-rent list");
  if (!room.roomId) throw new HttpError(409, "Assign a room first");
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

async function setRoomDirty(tx: Db, auth: AuthContext, roomId: string, reason: string) {
  await tx.update(s.rooms).set({ housekeepingStatus: "dirty", updatedAt: new Date() }).where(eq(s.rooms.id, roomId));
  await tx.insert(s.roomStatusHistory).values({ roomId, housekeepingStatus: "dirty", changedBy: auth.user.id, reason });
}

function event(tx: Db, reservationId: string, auth: AuthContext, eventType: string, from: string | null, to: string | null, details: object) {
  return tx.insert(s.reservationEvents).values({
    reservationId, eventType, fromStatus: from as any, toStatus: to as any, details, actorUserId: auth.user.id,
  });
}

function audit(auth: AuthContext, req: FastifyRequest, action: string, id: string, after: object) {
  return { propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "reservation", subjectId: id, after, ipAddress: req.ip };
}
