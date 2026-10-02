/**
 * Emergency mode: a fast, read-only list of who is in the building right now,
 * for a fire or evacuation. Every signed-in staff member can open it (no special
 * permission), and the web page caches the last copy so it still shows if the
 * network drops. Read-only: it never changes anything.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { requireAuth } from "../auth.js";

export const emergencyRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.get("/emergency", async (req) => {
    const auth = requireAuth(req);
    const [prop] = await db.select({ name: s.properties.name, timezone: s.properties.timezone })
      .from(s.properties).where(eq(s.properties.id, auth.propertyId));

    // Rooms with a guest in them right now: checked-in reservations that have a room assigned.
    const rows = await db.select({
      roomNumber: s.rooms.number,
      floor: s.rooms.floor,
      roomType: s.roomTypes.name,
      accessible: s.roomTypes.isAccessible,
      confirmation: s.reservations.confirmationNumber,
      guestFirst: s.guests.firstName,
      guestLast: s.guests.lastName,
      adults: s.reservations.adults,
      children: s.reservations.children,
      checkedInAt: s.reservations.checkedInAt,
    })
      .from(s.reservations)
      .innerJoin(s.reservationRooms, eq(s.reservationRooms.reservationId, s.reservations.id))
      .innerJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId))
      .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.status, "checked_in")))
      .orderBy(asc(s.rooms.floor), asc(sql`length(${s.rooms.number})`), asc(s.rooms.number));

    const guests = rows.reduce((n, r) => n + (r.adults ?? 1) + (r.children ?? 0), 0);
    return {
      generatedAt: new Date().toISOString(),
      hotel: { name: prop?.name ?? "", timezone: prop?.timezone ?? "UTC" },
      totals: { occupiedRooms: rows.length, guests, accessibleOccupied: rows.filter((r) => r.accessible).length },
      rooms: rows.map((r) => ({
        room: r.roomNumber, floor: r.floor, type: r.roomType, accessible: r.accessible,
        guest: `${r.guestFirst ?? ""} ${r.guestLast ?? ""}`.trim(), occupants: (r.adults ?? 1) + (r.children ?? 0),
        confirmation: r.confirmation, since: r.checkedInAt,
      })),
    };
  });
};
