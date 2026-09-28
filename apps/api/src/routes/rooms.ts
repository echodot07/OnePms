import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, getTableColumns, gt, isNull, lte, sql } from "drizzle-orm";
import { blockRoom, releaseBlock, setRoomHk } from "../domain/rooms.js";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { queueInventoryChange } from "../domain/channels.js";
import { addDays } from "../domain/dates.js";

const RoomTypeBody = z.object({
  code: z.string().trim().toUpperCase().min(1).max(12),
  name: z.string().trim().min(1),
  maxOccupancy: z.number().int().min(1).max(12),
  isAccessible: z.boolean(),
  sortOrder: z.number().int().min(0),
  isActive: z.boolean(),
});

const RoomBody = z.object({
  number: z.string().trim().min(1).max(10),
  roomTypeId: z.uuid(),
  floor: z.number().int().nullable(),
  notes: z.string().trim().nullable(),
  isActive: z.boolean(),
});

const StatusBody = z.object({
  housekeepingStatus: z.enum(s.housekeepingStatus.enumValues).optional(),
  serviceStatus: z.enum(["in_service", "out_of_order"]).optional(),
  reason: z.string().trim().max(500).optional(),
  /** Out of order until (not including) this date. */
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).refine((b) => b.housekeepingStatus || b.serviceStatus, "nothing to change");

const Id = z.object({ id: z.uuid() });

/** Sort "101" before "1001" and "99" before "101". */
const byRoomNumber = [sql`length(${s.rooms.number})`, asc(s.rooms.number)] as const;

export const roomRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  // ---------------------------------------------------------------- Room types
  app.get("/room-types", async (req) => {
    const auth = requireAuth(req);
    const counts = db.select({ roomTypeId: s.rooms.roomTypeId, n: sql<number>`count(*)::int`.as("n") })
      .from(s.rooms).where(eq(s.rooms.isActive, true)).groupBy(s.rooms.roomTypeId).as("counts");
    return db.select({ ...getTableColumns(s.roomTypes), roomCount: sql<number>`coalesce(${counts.n}, 0)` })
      .from(s.roomTypes).leftJoin(counts, eq(counts.roomTypeId, s.roomTypes.id))
      .where(eq(s.roomTypes.propertyId, auth.propertyId)).orderBy(asc(s.roomTypes.sortOrder));
  });

  app.post("/room-types", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const body = RoomTypeBody.parse(req.body);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.roomTypes).values({ ...body, propertyId: auth.propertyId }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room_type.created", subjectType: "room_type", subjectId: row!.id, after: row, ipAddress: req.ip });
      return row;
    });
  });

  app.patch("/room-types/:id", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const body = RoomTypeBody.partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.roomTypes).where(and(eq(s.roomTypes.id, id), eq(s.roomTypes.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Room type not found");
      const [row] = await tx.update(s.roomTypes).set(body).where(eq(s.roomTypes.id, id)).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room_type.updated", subjectType: "room_type", subjectId: id, before, after: row, ipAddress: req.ip });
      return row;
    });
  });

  // ---------------------------------------------------------------- Rooms
  app.get("/rooms", async (req) => {
    const auth = requireAuth(req);
    return db.select({ ...getTableColumns(s.rooms), roomTypeCode: s.roomTypes.code, roomTypeName: s.roomTypes.name })
      .from(s.rooms).innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId))
      .where(and(eq(s.rooms.propertyId, auth.propertyId), isNull(s.rooms.removedAt)))
      .orderBy(...byRoomNumber);
  });

  const assertType = async (propertyId: string, roomTypeId: string) => {
    const [t] = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.id, roomTypeId), eq(s.roomTypes.propertyId, propertyId)));
    if (!t) throw new HttpError(400, "Unknown room type");
  };

  app.post("/rooms", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const body = RoomBody.parse(req.body);
    await assertType(auth.propertyId, body.roomTypeId);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.rooms).values({ ...body, propertyId: auth.propertyId }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room.created", subjectType: "room", subjectId: row!.id, after: row, ipAddress: req.ip });
      return row;
    });
  });

  /** Add a run of rooms at once, e.g. 101–124. Numbers that already exist are skipped. */
  app.post("/rooms/bulk", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const body = z.object({
      from: z.string().trim().regex(/^\d{1,6}$/, "Room numbers must be digits"),
      to: z.string().trim().regex(/^\d{1,6}$/, "Room numbers must be digits"),
      prefix: z.string().trim().max(4).default(""),
      roomTypeId: z.uuid(),
      /** "auto" = the hundreds digit (101 → floor 1); a number sets every room; null = none. */
      floor: z.union([z.literal("auto"), z.number().int(), z.null()]).default("auto"),
    }).parse(req.body);
    const a = Number(body.from), b = Number(body.to);
    if (b < a) throw new HttpError(400, "The last room number must be the same as or after the first.");
    if (b - a + 1 > 500) throw new HttpError(400, "Add at most 500 rooms at a time.");
    await assertType(auth.propertyId, body.roomTypeId);
    const width = body.from.length; // keeps leading zeros, e.g. 001–024
    const numbers = Array.from({ length: b - a + 1 }, (_, i) => `${body.prefix}${String(a + i).padStart(width, "0")}`);
    if (numbers.some((n) => n.length > 10)) throw new HttpError(400, "Room numbers can be at most 10 characters.");
    return db.transaction(async (tx) => {
      const existing = new Set((await tx.select({ number: s.rooms.number }).from(s.rooms).where(and(eq(s.rooms.propertyId, auth.propertyId), isNull(s.rooms.removedAt)))).map((r) => r.number));
      const add = numbers.filter((n) => !existing.has(n));
      const skipped = numbers.filter((n) => existing.has(n));
      const floorOf = (i: number) => body.floor === "auto" ? (a + i >= 100 ? Math.floor((a + i) / 100) : null) : body.floor;
      const rows = add.length ? await tx.insert(s.rooms).values(add.map((number) => ({
        propertyId: auth.propertyId, number, roomTypeId: body.roomTypeId, floor: floorOf(numbers.indexOf(number)), notes: null, isActive: true,
      }))).returning() : [];
      if (rows.length) await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room.bulk_created", subjectType: "room", subjectId: rows[0]!.id, after: { rooms: `${add[0]}–${add[add.length - 1]}`, count: rows.length, skipped: skipped.join(", ") || null }, ipAddress: req.ip });
      return { created: rows.map((r) => r.number), skipped };
    });
  });

  /** Stops if the room has current or future bookings or an out-of-order block. */
  const assertRoomFree = async (tx: any, room: { id: string; number: string }, what: string) => {
    const [busy] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .where(and(eq(s.reservationRooms.roomId, room.id), eq(s.reservationRooms.state, "active"), sql`${s.reservations.status} in ('confirmed','checked_in')`));
    const [blocked] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.roomBlocks).where(and(eq(s.roomBlocks.roomId, room.id), isNull(s.roomBlocks.releasedAt)));
    if (busy!.n || blocked!.n) throw new HttpError(409, `Room ${room.number} has ${busy!.n ? "bookings" : "an out-of-order block"}. Move them first, then ${what}.`);
  };

  /** Today's business date. Read before a transaction opens (it uses its own connection). */
  const todayFor = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };
  /** Rooms to sell per type changed: send the next year of availability to the CRS. */
  const inventoryChanged = async (tx: any, propertyId: string, bd: string, roomTypeIds: string[], reason: string) => {
    for (const t of new Set(roomTypeIds)) await queueInventoryChange(tx, propertyId, t, bd, addDays(bd, 365), reason);
  };

  /**
   * Remove a room for good. It leaves the rooms list, the rack and inventory.
   * A room with past stays or history is kept in the background (hidden) so
   * old folios and reports still show its number; a brand-new room is deleted.
   */
  app.delete("/rooms/:id", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const bd = await todayFor(auth.propertyId);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, id), eq(s.rooms.propertyId, auth.propertyId), isNull(s.rooms.removedAt)));
      if (!before) throw new HttpError(404, "Room not found");
      await assertRoomFree(tx, before, "remove the room");
      let deleted = true;
      try {
        await tx.transaction(async (sp) => { await sp.delete(s.rooms).where(eq(s.rooms.id, id)); });
      } catch (e: any) {
        if ((e?.code ?? e?.cause?.code) !== "23503") throw e; // anything but "still used by history"
        deleted = false;
        await tx.update(s.rooms).set({ isActive: false, removedAt: new Date(), updatedAt: new Date() }).where(eq(s.rooms.id, id));
      }
      if (before.isActive) await inventoryChanged(tx, auth.propertyId, bd, [before.roomTypeId], "room removed");
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room.removed", subjectType: "room", subjectId: id, before, after: { number: before.number, removed: true, keptForHistory: !deleted }, ipAddress: req.ip });
      return { ok: true, number: before.number, deleted };
    });
  });

  app.patch("/rooms/:id", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const body = RoomBody.partial().strict().parse(req.body);
    if (body.roomTypeId) await assertType(auth.propertyId, body.roomTypeId);
    const bd = await todayFor(auth.propertyId);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, id), eq(s.rooms.propertyId, auth.propertyId), isNull(s.rooms.removedAt)));
      if (!before) throw new HttpError(404, "Room not found");
      // Room counts per type feed inventory, so type changes wait until the room has no bookings or blocks.
      const typeChanged = !!body.roomTypeId && body.roomTypeId !== before.roomTypeId;
      const activeChanged = body.isActive !== undefined && body.isActive !== before.isActive;
      if (typeChanged || body.isActive === false) await assertRoomFree(tx, before, "change the room");
      const [row] = await tx.update(s.rooms).set({ ...body, updatedAt: new Date() }).where(eq(s.rooms.id, id)).returning();
      if (typeChanged || activeChanged) await inventoryChanged(tx, auth.propertyId, bd, [before.roomTypeId, row!.roomTypeId], "room changed");
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room.updated", subjectType: "room", subjectId: id, before, after: row, ipAddress: req.ip });
      return row;
    });
  });

  /** Clean/dirty/inspected and out-of-order changes, with history. */
  app.patch("/rooms/:id/status", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const body = StatusBody.parse(req.body);
    if (body.housekeepingStatus && !auth.permissions.has("housekeeping.update")) throw new HttpError(403, "You can't change cleaning status");
    if (body.serviceStatus && !auth.permissions.has("room.block")) throw new HttpError(403, "You can't take rooms out of order");
    if (body.serviceStatus === "out_of_order" && (!body.reason || !body.until)) throw new HttpError(400, "Give a reason and the date it will be back");
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, p!.tz);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, id), eq(s.rooms.propertyId, auth.propertyId), isNull(s.rooms.removedAt)));
      if (!before) throw new HttpError(404, "Room not found");
      if (body.housekeepingStatus) await setRoomHk(tx, id, body.housekeepingStatus, auth.user.id, body.reason ?? null);
      if (body.serviceStatus === "out_of_order") {
        await blockRoom(tx, { propertyId: auth.propertyId, roomId: id, start: bd, end: body.until!, reason: body.reason!, userId: auth.user.id, businessDate: bd });
      } else if (body.serviceStatus === "in_service") {
        const blocks = await tx.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.roomId, id), isNull(s.roomBlocks.releasedAt), lte(s.roomBlocks.startDate, bd)));
        for (const b of blocks) await releaseBlock(tx, b.id, bd, auth.user.id, body.reason ?? "Back in service");
        if (!blocks.length && before.serviceStatus !== "in_service") {
          await tx.update(s.rooms).set({ serviceStatus: "in_service", updatedAt: new Date() }).where(eq(s.rooms.id, id));
          await tx.insert(s.roomStatusHistory).values({ roomId: id, serviceStatus: "in_service", changedBy: auth.user.id, reason: body.reason ?? "Back in service" });
        }
      }
      const [row] = await tx.select().from(s.rooms).where(eq(s.rooms.id, id));
      await writeAudit(tx, {
        propertyId: auth.propertyId, actorUserId: auth.user.id, action: "room.status_changed", subjectType: "room", subjectId: id,
        before: { housekeepingStatus: before.housekeepingStatus, serviceStatus: before.serviceStatus }, after: body, ipAddress: req.ip,
      });
      return row;
    });
  });

  app.get("/rooms/:id/history", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    return db.select({ ...getTableColumns(s.roomStatusHistory), by: s.users.displayName })
      .from(s.roomStatusHistory)
      .innerJoin(s.rooms, eq(s.rooms.id, s.roomStatusHistory.roomId))
      .leftJoin(s.users, eq(s.users.id, s.roomStatusHistory.changedBy))
      .where(and(eq(s.roomStatusHistory.roomId, id), eq(s.rooms.propertyId, auth.propertyId)))
      .orderBy(desc(s.roomStatusHistory.createdAt)).limit(50);
  });

  // ---------------------------------------------------------------- Room rack
  app.get("/room-rack", async (req) => {
    const auth = requireAuth(req);
    const [property] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const today = await businessDate(ctx, auth.propertyId, property!.timezone);

    const rooms = await db.select({
      id: s.rooms.id, number: s.rooms.number, floor: s.rooms.floor, notes: s.rooms.notes,
      housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus,
      roomTypeCode: s.roomTypes.code, roomTypeName: s.roomTypes.name,
      outOfOrderUntil: sql<string | null>`(select min(b.end_date)::text from room_blocks b where b.room_id = ${s.rooms.id} and b.released_at is null and b.start_date <= ${today} and b.end_date > ${today})`,
      outOfOrderReason: sql<string | null>`(select b.reason from room_blocks b where b.room_id = ${s.rooms.id} and b.released_at is null and b.start_date <= ${today} and b.end_date > ${today} limit 1)`,
    }).from(s.rooms).innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId))
      .where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)))
      .orderBy(...byRoomNumber);

    // Who is in each room tonight (checked in, or due in today).
    const stays = await db.select({
      roomId: s.reservationRooms.roomId, reservationId: s.reservations.id, status: s.reservations.status,
      confirmationNumber: s.reservations.confirmationNumber, departureDate: s.reservations.departureDate,
      guestName: sql<string>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`,
    }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(
        eq(s.reservations.propertyId, auth.propertyId), eq(s.reservationRooms.state, "active"),
        lte(s.reservationRooms.startDate, today), gt(s.reservationRooms.endDate, today),
        sql`${s.reservations.status} in ('confirmed','checked_in')`,
      ));
    const byRoom = new Map(stays.filter((x) => x.roomId).map((x) => [x.roomId!, x]));

    return { businessDate: today, rooms: rooms.map((r) => ({ ...r, stay: byRoom.get(r.id) ?? null })) };
  });
};
