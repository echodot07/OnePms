/**
 * Group blocks: rooms held for a group (wedding, team, tour) per room type
 * per night. Held rooms that aren't booked yet are taken off general sale
 * (front desk, SHR/channels); bookings made into the group use them up.
 * After the cutoff date, unbooked held rooms go back on sale by themselves.
 *
 *   held(type, night) = Σ over live groups of max(0, allotment − picked up)
 *   sellable          = rooms − sold − out of order + overbooking − held
 */
import { and, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { addDays, nightsBetween } from "./dates.js";
import { queueInventoryChange } from "./channels.js";

export type Allotment = Record<string, Record<string, number>>; // roomTypeId → night → rooms

const key = (typeId: string, night: string) => `${typeId}|${night}`;

/**
 * Rooms still held (not yet booked) per room type and night, in total and per group.
 * Only groups that aren't cancelled or released count.
 */
export async function groupHolds(db: Db, propertyId: string, nights: string[], roomTypeId?: string) {
  const total = new Map<string, number>();
  const byGroup = new Map<string, Map<string, number>>(); // groupId → key → remaining
  if (!nights.length) return { total, byGroup, remaining: (g: string, t: string, n: string) => byGroup.get(g)?.get(key(t, n)) ?? 0, held: (t: string, n: string) => total.get(key(t, n)) ?? 0 };
  const first = nights.reduce((a, b) => (a < b ? a : b)), last = nights.reduce((a, b) => (a > b ? a : b));
  const groups = await db.select({ id: s.groupBlocks.id, allotment: s.groupBlocks.allotment }).from(s.groupBlocks).where(and(
    eq(s.groupBlocks.propertyId, propertyId), ne(s.groupBlocks.status, "cancelled"), isNull(s.groupBlocks.releasedAt),
    sql`${s.groupBlocks.startDate} <= ${last}`, sql`${s.groupBlocks.endDate} > ${first}`,
  ));
  if (groups.length) {
    const want = new Set(nights);
    const picked = await pickup(db, groups.map((g) => g.id));
    for (const g of groups) {
      const m = new Map<string, number>();
      for (const [typeId, perNight] of Object.entries((g.allotment ?? {}) as Allotment)) {
        if (roomTypeId && typeId !== roomTypeId) continue;
        for (const [night, n] of Object.entries(perNight)) {
          if (!want.has(night) || !(n > 0)) continue;
          const left = Math.max(0, n - (picked.get(g.id)?.get(key(typeId, night)) ?? 0));
          if (!left) continue;
          m.set(key(typeId, night), left);
          total.set(key(typeId, night), (total.get(key(typeId, night)) ?? 0) + left);
        }
      }
      byGroup.set(g.id, m);
    }
  }
  return {
    total, byGroup,
    /** Rooms this group still holds for a type on a night. */
    remaining: (groupId: string, typeId: string, night: string) => byGroup.get(groupId)?.get(key(typeId, night)) ?? 0,
    /** All groups' held rooms for a type on a night. */
    held: (typeId: string, night: string) => total.get(key(typeId, night)) ?? 0,
  };
}

/** Rooms booked into each group, per room type and night (active bookings only). */
export async function pickup(db: Db, groupIds: string[]) {
  const out = new Map<string, Map<string, number>>();
  if (!groupIds.length) return out;
  const rows = await db.select({ groupId: s.reservations.groupBlockId, typeId: s.reservationRooms.roomTypeId, start: s.reservationRooms.startDate, end: s.reservationRooms.endDate })
    .from(s.reservationRooms).innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
    .where(and(inArray(s.reservations.groupBlockId, groupIds), eq(s.reservationRooms.state, "active"), sql`${s.reservations.status} not in ('cancelled','no_show')`));
  for (const r of rows) {
    const m = out.get(r.groupId!) ?? new Map<string, number>();
    for (const n of nightsBetween(r.start, r.end)) m.set(key(r.typeId, n), (m.get(key(r.typeId, n)) ?? 0) + 1);
    out.set(r.groupId!, m);
  }
  return out;
}

/** Tell the CRS the sellable counts changed for every type/night a group touches. */
export async function queueGroupInventory(tx: Db, propertyId: string, allotments: Allotment[], reason: string) {
  const span = new Map<string, { from: string; to: string }>();
  for (const a of allotments) for (const [typeId, perNight] of Object.entries(a ?? {})) {
    for (const night of Object.keys(perNight)) {
      const cur = span.get(typeId);
      const after = addDays(night, 1);
      span.set(typeId, { from: !cur || night < cur.from ? night : cur.from, to: !cur || after > cur.to ? after : cur.to });
    }
  }
  for (const [typeId, { from, to }] of span) await queueInventoryChange(tx, propertyId, typeId, from, to, reason);
}

/**
 * Cutoff passed: unbooked held rooms go back on sale (and to the channels).
 * Runs from the scheduler; `today` per hotel.
 */
export async function releaseCutoffGroups(db: Db, now = new Date()) {
  const props = await db.select({ id: s.properties.id, tz: s.properties.timezone }).from(s.properties);
  let released = 0;
  for (const p of props) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: p.tz }).format(now);
    const due = await db.select().from(s.groupBlocks).where(and(eq(s.groupBlocks.propertyId, p.id), isNull(s.groupBlocks.releasedAt), ne(s.groupBlocks.status, "cancelled"), lt(s.groupBlocks.cutoffDate, today)));
    for (const g of due) {
      await db.transaction(async (tx) => {
        await tx.update(s.groupBlocks).set({ releasedAt: new Date(), updatedAt: new Date() }).where(eq(s.groupBlocks.id, g.id));
        await queueGroupInventory(tx, p.id, [g.allotment as Allotment], "group cutoff released");
      });
      released++;
    }
  }
  return released;
}
