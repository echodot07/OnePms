import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, getTableColumns, gt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";

const RoomTypeBody = z.object({
  code: z.string().trim().toUpperCase().min(1).max(12),
  name: z.string().trim().min(1),
  maxOccupancy: z.number().int().min(1).max(12),
  defaultRateCents: z.number().int().min(0).max(10_000_00).nullable(),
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
  serviceStatus: z.enum(s.roomServiceStatus.enumValues).optional(),
  reason: z.string().trim().max(500).optional(),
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
      .where(eq(s.rooms.propertyId, auth.propertyId))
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

  app.patch("/rooms/:id", { preHandler: can("settings.rooms") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const body = RoomBody.partial().strict().parse(req.body);
    if (body.roomTypeId) await assertType(auth.propertyId, body.roomTypeId);
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, id), eq(s.rooms.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Room not found");
      const [row] = await tx.update(s.rooms).set({ ...body, updatedAt: new Date() }).where(eq(s.rooms.id, id)).returning();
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
    if (body.serviceStatus && body.serviceStatus !== "in_service" && !body.reason) throw new HttpError(400, "Give a reason for taking the room out of order");
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, id), eq(s.rooms.propertyId, auth.propertyId)));
      if (!before) throw new HttpError(404, "Room not found");
      const set: Partial<typeof s.rooms.$inferInsert> = { updatedAt: new Date() };
      if (body.housekeepingStatus) set.housekeepingStatus = body.housekeepingStatus;
      if (body.serviceStatus) set.serviceStatus = body.serviceStatus;
      const [row] = await tx.update(s.rooms).set(set).where(eq(s.rooms.id, id)).returning();
      await tx.insert(s.roomStatusHistory).values({
        roomId: id, housekeepingStatus: body.housekeepingStatus ?? null, serviceStatus: body.serviceStatus ?? null,
        changedBy: auth.user.id, reason: body.reason ?? null,
      });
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
