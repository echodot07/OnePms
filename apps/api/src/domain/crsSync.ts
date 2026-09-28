/**
 * Safety net for SHR: every 5 minutes, work out what SHR should have for the
 * next 365 nights (rooms to sell per room type, prices per rate, minimum
 * stay and other restrictions) and compare it with what OnePMS last queued.
 * Anything different is queued again. Changes are still queued the moment
 * they happen; this catches anything that slipped through (for example a
 * change made straight in the database, or a message that was lost).
 */
import { and, eq, gte, inArray, lt } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { addDays, nightsBetween } from "./dates.js";
import { nightlyRates, sellableByNight } from "./stay.js";
import { queueCrs, queueInventoryChange } from "./channels.js";
import { HORIZON_DAYS } from "../integrations/shr/ari.js";
import { outboundRates, outboundRoomCodes } from "../integrations/shr/mappings.js";

type Cell = number | string | null;
type Snapshot = Record<string, Cell[]>;

/** What SHR should have right now, night by night from `bd`. Only mapped room types and rates are published. */
export async function ariSnapshot(db: Db, propertyId: string, bd: string): Promise<Snapshot> {
  const nights = nightsBetween(bd, addDays(bd, HORIZON_DAYS));
  const rooms = await outboundRoomCodes(db, propertyId);
  const plans = [...new Map((await outboundRates(db, propertyId)).map((m) => [m.ratePlanId, m])).values()];
  const typeIds = [...rooms.keys()];
  const out: Snapshot = {};
  if (!typeIds.length) return out;
  for (const t of typeIds) {
    out[`avail:${t}`] = (await sellableByNight(db, propertyId, t, nights)).map((c) => c.count);
    for (const p of plans) {
      try { out[`rate:${p.ratePlanId}:${t}`] = (await nightlyRates(db, propertyId, t, nights, p.ratePlanId)).map((x) => x.rateCents); }
      catch { out[`rate:${p.ratePlanId}:${t}`] = nights.map(() => null); }
    }
  }
  const rows = await db.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.propertyId, propertyId), inArray(s.rateRestrictions.roomTypeId, typeIds),
    gte(s.rateRestrictions.stayDate, bd), lt(s.rateRestrictions.stayDate, addDays(bd, HORIZON_DAYS))));
  const index = new Map(nights.map((d, i) => [d, i]));
  for (const t of typeIds) out[`restr:${t}`] = nights.map(() => "");
  for (const r of rows.sort((a, b) => `${a.ratePlanId}`.localeCompare(`${b.ratePlanId}`))) {
    const i = index.get(r.stayDate);
    if (i == null) continue;
    const cell = `${r.ratePlanId ?? "*"}:${r.stopSell ? 1 : 0}${r.closedToArrival ? 1 : 0}${r.closedToDeparture ? 1 : 0}:${r.minStay ?? ""}-${r.maxStay ?? ""}`;
    const arr = out[`restr:${r.roomTypeId}`]!;
    arr[i] = arr[i] ? `${arr[i]}|${cell}` : cell;
  }
  return out;
}

/** Nights (first, last) where `now` differs from `before`; `before` may start on an earlier date. */
function changedRange(now: Cell[], before: Cell[] | undefined, shift: number, start: string) {
  let first = -1, last = -1;
  for (let i = 0; i < now.length; i++) {
    const old = before ? before[i + shift] : undefined;
    if (old === undefined || old !== now[i]) { if (first < 0) first = i; last = i; }
  }
  return first < 0 ? null : { from: addDays(start, first), to: addDays(start, last) };
}

/** One hotel: compare and queue what's different. Only while the SHR connection is switched on. */
export async function reconcileCrs(db: Db, propertyId: string, now = new Date()) {
  const [conn] = await db.select().from(s.integrationConnections).where(and(eq(s.integrationConnections.propertyId, propertyId), eq(s.integrationConnections.integration, "shr_htng")));
  if (!conn?.enabled) return { skipped: "SHR connection is off" as const };
  const [bdRow] = await db.select().from(s.businessDates).where(eq(s.businessDates.propertyId, propertyId));
  if (!bdRow) return { skipped: "no business date yet" as const };
  const bd = bdRow.currentDate;
  const snap = await ariSnapshot(db, propertyId, bd);
  const [prev] = await db.select().from(s.crsSyncState).where(eq(s.crsSyncState.propertyId, propertyId));
  const before = (prev?.snapshot ?? {}) as Snapshot;
  const shift = prev ? Math.max(0, Math.round((Date.parse(bd) - Date.parse(prev.startDate)) / 86_400_000)) : 0;
  let queued = 0;
  await db.transaction(async (tx) => {
    for (const [key, vals] of Object.entries(snap)) {
      const r = changedRange(vals, before[key], shift, bd);
      if (!r) continue;
      const [kind, a, b] = key.split(":") as [string, string, string | undefined];
      if (kind === "avail") await queueInventoryChange(tx, propertyId, a, r.from, addDays(r.to, 1), "5-minute check");
      else if (kind === "rate") await queueCrs(tx, propertyId, "ari_rate", { ratePlanId: a, roomTypeId: b, from: r.from, to: r.to, reasons: ["5-minute check"] });
      else await queueCrs(tx, propertyId, "ari_restriction", { roomTypeIds: [a], ratePlanId: null, from: r.from, to: r.to, reasons: ["5-minute check"] });
      queued++;
    }
    const values = { startDate: bd, snapshot: snap, checkedAt: now, ...(queued ? { lastQueuedAt: now, lastQueued: queued } : {}) };
    await tx.insert(s.crsSyncState).values({ propertyId, ...values }).onConflictDoUpdate({ target: s.crsSyncState.propertyId, set: values });
  });
  return { queued };
}

/** Every hotel with SHR switched on. */
export async function reconcileAllCrs(db: Db, now = new Date()) {
  const conns = await db.select({ propertyId: s.integrationConnections.propertyId }).from(s.integrationConnections)
    .where(and(eq(s.integrationConnections.integration, "shr_htng"), eq(s.integrationConnections.enabled, true)));
  const out: { propertyId: string; queued: number }[] = [];
  for (const c of conns) {
    const r = await reconcileCrs(db, c.propertyId, now);
    if ("queued" in r) out.push({ propertyId: c.propertyId, queued: r.queued });
  }
  return out;
}
