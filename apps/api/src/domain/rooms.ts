/** Room status changes and out-of-order blocks (with inventory). */
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";
import { maxDate } from "./dates.js";
import { adjustOutOfOrder } from "./stay.js";
import { queueAvailabilityChange, queueInventoryChange } from "./channels.js";

type Hk = (typeof s.housekeepingStatus.enumValues)[number];

/** Changes cleaning status and records it in the room's history. */
export async function setRoomHk(tx: Db, roomId: string, status: Hk, userId: string | null, reason: string | null) {
  await tx.update(s.rooms).set({ housekeepingStatus: status, updatedAt: new Date() }).where(eq(s.rooms.id, roomId));
  await tx.insert(s.roomStatusHistory).values({ roomId, housekeepingStatus: status, changedBy: userId, reason });
}

async function setService(tx: Db, roomId: string, status: "in_service" | "out_of_order", userId: string | null, reason: string | null) {
  await tx.update(s.rooms).set({ serviceStatus: status, updatedAt: new Date() }).where(eq(s.rooms.id, roomId));
  await tx.insert(s.roomStatusHistory).values({ roomId, serviceStatus: status, changedBy: userId, reason });
}

/**
 * Takes a room out of order for [start, end). Refused if a guest is booked
 * into that room for those nights, or if the room type is sold out.
 */
export async function blockRoom(tx: Db, o: {
  propertyId: string; roomId: string; start: string; end: string; reason: string; ticketId?: string | null; userId: string; businessDate: string;
}) {
  if (o.end <= o.start) throw new HttpError(400, "The end date must be after the start date");
  const [room] = await tx.select().from(s.rooms).where(and(eq(s.rooms.id, o.roomId), eq(s.rooms.propertyId, o.propertyId))).for("update");
  if (!room) throw new HttpError(404, "Room not found");

  const [overlap] = await tx.select({ id: s.roomBlocks.id }).from(s.roomBlocks).where(and(
    eq(s.roomBlocks.roomId, o.roomId), isNull(s.roomBlocks.releasedAt), sql`${s.roomBlocks.startDate} < ${o.end}`, sql`${s.roomBlocks.endDate} > ${o.start}`,
  ));
  if (overlap) throw new HttpError(409, `Room ${room.number} is already out of order for some of those nights. Change that block instead.`);

  const guests = await tx.select({ conf: s.reservations.confirmationNumber, status: s.reservations.status }).from(s.reservationRooms)
    .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
    .where(and(eq(s.reservationRooms.roomId, o.roomId), eq(s.reservationRooms.state, "active"),
      sql`${s.reservationRooms.startDate} < ${o.end}`, sql`${s.reservationRooms.endDate} > ${o.start}`,
      sql`${s.reservations.status} in ('confirmed','checked_in')`));
  if (guests.length) throw new HttpError(409, `Room ${room.number} has guests booked for those nights (${guests.map((g) => g.conf).join(", ")}). Move them to another room first.`);

  await adjustOutOfOrder(tx, o.propertyId, room.roomTypeId, o.start, o.end, 1);
  const [block] = await tx.insert(s.roomBlocks).values({
    propertyId: o.propertyId, roomId: o.roomId, startDate: o.start, endDate: o.end, reason: o.reason,
    maintenanceTicketId: o.ticketId ?? null, createdBy: o.userId,
  }).returning();
  if (o.start <= o.businessDate) await setService(tx, o.roomId, "out_of_order", o.userId, o.reason);
  await queueAvailabilityChange(tx, o.propertyId, o.roomId, o.start, o.end, "blocked");
  return block!;
}

/** Puts the room back in service from `from` (usually today). Unused nights become sellable again. */
export async function releaseBlock(tx: Db, blockId: string, from: string, userId: string | null, reason: string) {
  const [b] = await tx.select().from(s.roomBlocks).where(eq(s.roomBlocks.id, blockId)).for("update");
  if (!b || b.releasedAt) return null;
  const [room] = await tx.select().from(s.rooms).where(eq(s.rooms.id, b.roomId));
  const releaseFrom = maxDate(from, b.startDate);
  if (releaseFrom < b.endDate) {
    await adjustOutOfOrder(tx, b.propertyId, room!.roomTypeId, releaseFrom, b.endDate, -1);
    await queueAvailabilityChange(tx, b.propertyId, b.roomId, releaseFrom, b.endDate, "unblocked");
  }
  // The block now covers only the nights it really took (may be zero).
  await tx.update(s.roomBlocks).set({ releasedAt: new Date(), endDate: releaseFrom < b.endDate ? releaseFrom : b.endDate }).where(eq(s.roomBlocks.id, blockId));
  if (room!.serviceStatus !== "in_service") {
    await setService(tx, b.roomId, "in_service", userId, reason);
    await setRoomHk(tx, b.roomId, "dirty", userId, "Back in service, needs cleaning");
  }
  return b;
}

/** Change how long a room stays out of order. */
export async function changeBlockEnd(tx: Db, blockId: string, newEnd: string, businessDate: string) {
  const [b] = await tx.select().from(s.roomBlocks).where(eq(s.roomBlocks.id, blockId)).for("update");
  if (!b || b.releasedAt) throw new HttpError(404, "Block not found");
  if (newEnd <= maxDate(b.startDate, businessDate)) throw new HttpError(400, "To end it today, use Back in service");
  const [room] = await tx.select().from(s.rooms).where(eq(s.rooms.id, b.roomId));
  if (newEnd > b.endDate) {
    const guests = await tx.select({ conf: s.reservations.confirmationNumber }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .where(and(eq(s.reservationRooms.roomId, b.roomId), eq(s.reservationRooms.state, "active"),
        sql`${s.reservationRooms.startDate} < ${newEnd}`, sql`${s.reservationRooms.endDate} > ${b.endDate}`, sql`${s.reservations.status} in ('confirmed','checked_in')`));
    if (guests.length) throw new HttpError(409, `Room ${room!.number} is booked then (${guests.map((g) => g.conf).join(", ")}). Move them first.`);
    await adjustOutOfOrder(tx, b.propertyId, room!.roomTypeId, b.endDate, newEnd, 1);
    await queueInventoryChange(tx, b.propertyId, room!.roomTypeId, b.endDate, newEnd, "out_of_order");
  } else {
    await adjustOutOfOrder(tx, b.propertyId, room!.roomTypeId, newEnd, b.endDate, -1);
    await queueInventoryChange(tx, b.propertyId, room!.roomTypeId, newEnd, b.endDate, "back_in_service");
  }
  await tx.update(s.roomBlocks).set({ endDate: newEnd }).where(eq(s.roomBlocks.id, blockId));
}

/**
 * After the business date moves: blocks that start today take the room out,
 * blocks that ended put it back in service.
 */
export async function syncBlocks(tx: Db, propertyId: string, businessDate: string) {
  const ended = await tx.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.propertyId, propertyId), isNull(s.roomBlocks.releasedAt), lte(s.roomBlocks.endDate, businessDate)));
  for (const b of ended) await releaseBlock(tx, b.id, b.endDate, null, "Out-of-order period ended");
  const starting = await tx.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.propertyId, propertyId), isNull(s.roomBlocks.releasedAt),
    lte(s.roomBlocks.startDate, businessDate), gt(s.roomBlocks.endDate, businessDate)));
  for (const b of starting) {
    const [room] = await tx.select().from(s.rooms).where(eq(s.rooms.id, b.roomId));
    if (room?.serviceStatus === "in_service") await setService(tx, b.roomId, "out_of_order", null, b.reason);
  }
}

export async function activeBlock(tx: Db, roomId: string, businessDate: string) {
  const [b] = await tx.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.roomId, roomId), isNull(s.roomBlocks.releasedAt), gt(s.roomBlocks.endDate, businessDate)))
    .orderBy(s.roomBlocks.startDate).limit(1);
  return b ?? null;
}
