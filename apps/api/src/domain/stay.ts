import { and, asc, eq, gte, inArray, lte, or, isNull, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";
import { nightsBetween } from "./dates.js";
import { derivePrice, queueInventoryChange } from "./channels.js";
import { groupHolds } from "./groups.js";

// ---------------------------------------------------------------- Inventory

async function sellableRooms(tx: Db, roomTypeId: string) {
  const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.rooms)
    .where(and(eq(s.rooms.roomTypeId, roomTypeId), eq(s.rooms.isActive, true)));
  return r?.n ?? 0;
}

async function overbookLimit(tx: Db, propertyId: string) {
  const [p] = await tx.select({ on: s.properties.overbookingEnabled, limit: s.properties.defaultOverbookLimit })
    .from(s.properties).where(eq(s.properties.id, propertyId));
  return p?.on ? p.limit : 0;
}

/**
 * Sells (delta > 0) or releases (delta < 0) one room of a type for each night
 * from `from` to `to`. Rows are locked, so two clerks can't both sell the
 * last room; the database CHECK constraint is the final backstop.
 */
export async function adjustInventory(tx: Db, propertyId: string, roomTypeId: string, from: string, to: string, delta: 1 | -1, opts: { force?: boolean; groupBlockId?: string | null } = {}) {
  const nights = nightsBetween(from, to);
  if (!nights.length) return;
  const { rows, limit } = await lockNights(tx, propertyId, roomTypeId, nights);

  // The CRS gets the new counts for these nights (sent later by the background sender).
  await queueInventoryChange(tx, propertyId, roomTypeId, from, to, delta > 0 ? "sold" : "released");

  // Forced (night audit keeping a guest who didn't leave): the guest is already in the room, so allow an oversell.
  if (delta > 0 && opts.force) {
    await tx.update(s.roomTypeInventory)
      .set({ sold: sql`${s.roomTypeInventory.sold} + 1`, overbookLimit: sql`greatest(${s.roomTypeInventory.overbookLimit}, ${s.roomTypeInventory.sold} + 1 - ${s.roomTypeInventory.physicalRooms} + ${s.roomTypeInventory.outOfOrder})`, updatedAt: new Date() })
      .where(and(eq(s.roomTypeInventory.roomTypeId, roomTypeId), inArray(s.roomTypeInventory.stayDate, nights)));
    return;
  }
  if (delta > 0) {
    // Rooms held for groups aren't for sale, except to a booking in that group (it uses one of its own held rooms).
    const holds = await groupHolds(tx, propertyId, nights, roomTypeId);
    const own = (night: string) => (opts.groupBlockId && holds.remaining(opts.groupBlockId, roomTypeId, night) > 0 ? 1 : 0);
    const full = rows.find((r) => r.sold + 1 + holds.held(roomTypeId, r.stayDate) - own(r.stayDate) > r.physicalRooms - r.outOfOrder + limit);
    if (full) throw new HttpError(409, holds.held(roomTypeId, full.stayDate) > 0
      ? `Sold out on ${full.stayDate}: the rooms left are held for a group. Book it into the group, or change the group's rooms.`
      : `Sold out: no rooms of this type left on ${full.stayDate}.`);
  }

  await tx.update(s.roomTypeInventory)
    .set({ sold: sql`${s.roomTypeInventory.sold} + ${delta}`, updatedAt: new Date() })
    .where(and(eq(s.roomTypeInventory.roomTypeId, roomTypeId), inArray(s.roomTypeInventory.stayDate, nights)));
}

/**
 * Out-of-order rooms can't be sold. Blocking fails if a night is already
 * fully booked (someone would lose their room).
 */
export async function adjustOutOfOrder(tx: Db, propertyId: string, roomTypeId: string, from: string, to: string, delta: 1 | -1) {
  const nights = nightsBetween(from, to);
  if (!nights.length) return;
  const { rows, limit } = await lockNights(tx, propertyId, roomTypeId, nights);
  if (delta > 0) {
    const holds = await groupHolds(tx, propertyId, nights, roomTypeId);
    const full = rows.find((r) => r.sold + holds.held(roomTypeId, r.stayDate) > r.physicalRooms - (r.outOfOrder + 1) + limit);
    if (full) throw new HttpError(409, `Can't take the room out: this room type is fully booked on ${full.stayDate}. Move a booking or pick other dates.`);
  }
  await tx.update(s.roomTypeInventory)
    .set({ outOfOrder: sql`greatest(0, ${s.roomTypeInventory.outOfOrder} + ${delta})`, updatedAt: new Date() })
    .where(and(eq(s.roomTypeInventory.roomTypeId, roomTypeId), inArray(s.roomTypeInventory.stayDate, nights)));
}

async function lockNights(tx: Db, propertyId: string, roomTypeId: string, nights: string[]) {
  const physical = await sellableRooms(tx, roomTypeId);
  const limit = await overbookLimit(tx, propertyId);

  // Make sure a row exists for every night, with today's room count and
  // limit. Past oversells (if overbooking was on) stay valid.
  for (const night of nights) {
    await tx.execute(sql`
      insert into room_type_inventory (property_id, room_type_id, stay_date, physical_rooms, overbook_limit, sold)
      values (${propertyId}, ${roomTypeId}, ${night}, ${physical}, ${limit}, 0)
      on conflict (room_type_id, stay_date) do update set
        physical_rooms = excluded.physical_rooms,
        overbook_limit = greatest(excluded.overbook_limit,
          room_type_inventory.sold - excluded.physical_rooms + room_type_inventory.out_of_order),
        updated_at = now()`);
  }

  const rows = await tx.select().from(s.roomTypeInventory)
    .where(and(eq(s.roomTypeInventory.roomTypeId, roomTypeId), inArray(s.roomTypeInventory.stayDate, nights)))
    .orderBy(asc(s.roomTypeInventory.stayDate)).for("update");
  return { rows, limit };
}

/** Rooms of each type still available for every night of a stay (group-held rooms excluded, except the group's own when booking into it). */
export async function availability(db: Db, propertyId: string, arrival: string, departure: string, opts: { groupBlockId?: string | null } = {}) {
  const nights = nightsBetween(arrival, departure);
  const limit = await overbookLimit(db, propertyId);
  const types = await db.select({ ...roomTypeCols, physical: sql<number>`count(${s.rooms.id}) filter (where ${s.rooms.isActive})::int` })
    .from(s.roomTypes).leftJoin(s.rooms, eq(s.rooms.roomTypeId, s.roomTypes.id))
    .where(and(eq(s.roomTypes.propertyId, propertyId), eq(s.roomTypes.isActive, true)))
    .groupBy(s.roomTypes.id).orderBy(asc(s.roomTypes.sortOrder));
  const inv = nights.length ? await db.select().from(s.roomTypeInventory)
    .where(and(eq(s.roomTypeInventory.propertyId, propertyId), inArray(s.roomTypeInventory.stayDate, nights))) : [];

  const holds = await groupHolds(db, propertyId, nights);
  return types.map((t) => {
    const left = nights.map((n) => {
      const row = inv.find((r) => r.roomTypeId === t.id && r.stayDate === n);
      const held = holds.held(t.id, n) - (opts.groupBlockId ? holds.remaining(opts.groupBlockId, t.id, n) : 0);
      return t.physical - (row?.sold ?? 0) - (row?.outOfOrder ?? 0) + limit - held;
    });
    return { ...t, available: Math.max(0, Math.min(...left, t.physical + limit)) };
  });
}

/**
 * Rooms of one type still sellable on each night: the same rule as
 * availability() (rooms − sold − out of order + overbooking allowance, so
 * the overbooking switch is respected), capped by the channel allotment.
 * This is what gets published to SHR.
 */
export async function sellableByNight(db: Db, propertyId: string, roomTypeId: string, nights: string[]) {
  if (!nights.length) return [];
  const limit = await overbookLimit(db, propertyId);
  const physical = await sellableRooms(db, roomTypeId);
  const inv = await db.select().from(s.roomTypeInventory)
    .where(and(eq(s.roomTypeInventory.propertyId, propertyId), eq(s.roomTypeInventory.roomTypeId, roomTypeId), inArray(s.roomTypeInventory.stayDate, nights)));
  const holds = await groupHolds(db, propertyId, nights, roomTypeId);
  return nights.map((date) => {
    const row = inv.find((r) => r.stayDate === date);
    let left = physical - (row?.sold ?? 0) - (row?.outOfOrder ?? 0) + limit - holds.held(roomTypeId, date);
    if (row?.channelAllotment != null) left = Math.min(left, row.channelAllotment);
    return { date, count: Math.max(0, left) };
  });
}

const roomTypeCols = {
  id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name, maxOccupancy: s.roomTypes.maxOccupancy,
};

// ---------------------------------------------------------------- Pricing & tax

export interface NightQuote {
  date: string; rateCents: number; taxCents: number;
  taxes: { code: string; name: string; ruleId: string; cents: number }[];
  /** Taxes skipped this night: long-stay exemption, or the reservation is marked tax exempt. */
  exempt: { code: string; name: string; ruleId: string; wouldBeCents: number }[];
  exemptReason: "long_stay" | "manual" | null;
}

/** A reservation marked tax exempt by a manager (only its flag matters here). */
export type Exemption = { taxExempt: boolean } | null | undefined;

/**
 * Price for each night on a rate plan: a daily_rates row for that date if
 * set, else the plan's standard price for the room type.
 */
export async function nightlyRates(db: Db, propertyId: string, roomTypeId: string, nights: string[], ratePlanId: string): Promise<{ date: string; rateCents: number }[]> {
  const [type] = await db.select().from(s.roomTypes).where(and(eq(s.roomTypes.id, roomTypeId), eq(s.roomTypes.propertyId, propertyId)));
  if (!type) throw new HttpError(400, "Unknown room type");
  const [plan] = await db.select().from(s.ratePlans).where(and(eq(s.ratePlans.id, ratePlanId), eq(s.ratePlans.propertyId, propertyId)));
  if (!plan) throw new HttpError(400, "Unknown rate code");
  // A linked rate (e.g. Expedia Weekly) is its parent's price that night ± the adjustment.
  if (plan.parentRatePlanId) {
    const base = await nightlyRates(db, propertyId, roomTypeId, nights, plan.parentRatePlanId);
    return base.map((n) => ({ date: n.date, rateCents: derivePrice(n.rateCents, plan.derivedPercent, plan.derivedAmountCents) }));
  }
  const [std] = await db.select().from(s.ratePlanPrices).where(and(eq(s.ratePlanPrices.ratePlanId, ratePlanId), eq(s.ratePlanPrices.roomTypeId, roomTypeId)));
  const daily = nights.length ? await db.select().from(s.dailyRates).where(and(
    eq(s.dailyRates.ratePlanId, ratePlanId), eq(s.dailyRates.roomTypeId, roomTypeId), inArray(s.dailyRates.stayDate, nights),
  )) : [];
  return nights.map((date) => {
    const cents = daily.find((d) => d.stayDate === date)?.amountCents ?? std?.nightlyCents;
    if (cents == null) throw new HttpError(400, `No ${plan.code} price set for ${type.code}. Set it in Settings → Rates.`);
    return { date, rateCents: cents };
  });
}

export type RatePlan = typeof s.ratePlans.$inferSelect;

/** Active rate plans, with which room types have a price. */
export async function ratePlansWithPrices(db: Db, propertyId: string) {
  const plans = await db.select().from(s.ratePlans).where(eq(s.ratePlans.propertyId, propertyId)).orderBy(asc(s.ratePlans.sortOrder), asc(s.ratePlans.code));
  const prices = plans.length ? await db.select().from(s.ratePlanPrices).where(inArray(s.ratePlanPrices.ratePlanId, plans.map((p) => p.id))) : [];
  const own = (id: string) => Object.fromEntries(prices.filter((x) => x.ratePlanId === id).map((x) => [x.roomTypeId, x.nightlyCents]));
  return plans.map((p) => {
    const parent = p.parentRatePlanId ? plans.find((x) => x.id === p.parentRatePlanId) : null;
    // Linked plans have no prices of their own: they follow the parent.
    const list: Record<string, number> = parent ? Object.fromEntries(Object.entries(own(parent.id)).map(([t, c]) => [t, derivePrice(c, p.derivedPercent, p.derivedAmountCents)])) : own(p.id);
    return { ...p, parentCode: parent?.code ?? null, prices: list };
  });
}

/**
 * Length-of-stay rule: the active auto-select plan whose night range fits.
 * Falls back to BAR, with a warning, when that plan has no price for the
 * room type yet.
 */
export function pickRatePlan(plans: Awaited<ReturnType<typeof ratePlansWithPrices>>, nights: number, roomTypeId: string) {
  const tier = plans.find((p) => p.isActive && p.autoSelect && nights >= p.minNights && (p.maxNights == null || nights <= p.maxNights));
  const bar = plans.find((p) => p.code === "BAR");
  if (tier && tier.prices[roomTypeId] != null) return { plan: tier, warning: null };
  if (tier && bar && tier.id !== bar.id) return { plan: bar, warning: `${tier.name} has no price for this room type yet, so the nightly rate is used.` };
  return { plan: tier ?? bar ?? null, warning: null };
}

/**
 * Adds room tax to each night using the tax version in force that night.
 * Long stay: nights after `exemptAfterNights` are tax-free. `nightOffset`
 * is how many nights the guest already stayed before `nights[0]` (for
 * extensions), so the 31st night is counted correctly.
 */
export async function withTax(db: Db, propertyId: string, nights: { date: string; rateCents: number }[], nightOffset = 0, exemption?: Exemption): Promise<NightQuote[]> {
  if (!nights.length) return [];
  const first = nights[0]!.date, last = nights[nights.length - 1]!.date;
  const rules = await db.select().from(s.taxRules).where(and(
    eq(s.taxRules.propertyId, propertyId), eq(s.taxRules.appliesTo, "room"),
    lte(s.taxRules.effectiveFrom, last), or(isNull(s.taxRules.effectiveTo), gte(s.taxRules.effectiveTo, first)),
  )).orderBy(asc(s.taxRules.sortOrder));

  return nights.map((n, i) => {
    const nightNumber = nightOffset + i + 1;
    const inForce = rules.filter((r) => r.effectiveFrom <= n.date && (!r.effectiveTo || r.effectiveTo >= n.date));
    const amount = (r: (typeof rules)[number]) => Math.round((n.rateCents * Number(r.ratePercent ?? 0)) / 100) + (r.flatAmountCents ?? 0);
    const longStay = (r: (typeof rules)[number]) => !!r.exemptAfterNights && nightNumber > r.exemptAfterNights;
    const isExempt = (r: (typeof rules)[number]) => !!exemption?.taxExempt || longStay(r);
    const taxes = inForce.filter((r) => !isExempt(r)).map((r) => ({ code: r.code, name: r.name, ruleId: r.id, cents: amount(r) }));
    const exempt = inForce.filter(isExempt).map((r) => ({ code: r.code, name: r.name, ruleId: r.id, wouldBeCents: amount(r) }));
    const exemptReason = !exempt.length ? null : exemption?.taxExempt ? "manual" as const : "long_stay" as const;
    return { ...n, taxes, exempt, exemptReason, taxCents: taxes.reduce((a, t) => a + t.cents, 0) };
  });
}

/**
 * Why a stay can't be sold under the restrictions calendar (empty = fine).
 * Rows for "all rate codes" and for this rate code both count.
 */
export async function restrictionProblems(db: Db, propertyId: string, roomTypeId: string, ratePlanId: string | null, arrival: string, departure: string) {
  const nights = nightsBetween(arrival, departure);
  const dates = [...nights, departure];
  const rows = await db.select().from(s.rateRestrictions).where(and(
    eq(s.rateRestrictions.propertyId, propertyId), eq(s.rateRestrictions.roomTypeId, roomTypeId), inArray(s.rateRestrictions.stayDate, dates),
    ratePlanId ? or(isNull(s.rateRestrictions.ratePlanId), eq(s.rateRestrictions.ratePlanId, ratePlanId)) : isNull(s.rateRestrictions.ratePlanId),
  ));
  const out: string[] = [];
  const stop = rows.filter((r) => r.stopSell && nights.includes(r.stayDate)).map((r) => r.stayDate).sort();
  if (stop.length) out.push(`Stop-sell on ${stop.join(", ")}`);
  if (rows.some((r) => r.closedToArrival && r.stayDate === arrival)) out.push(`Closed to arrival on ${arrival}`);
  if (rows.some((r) => r.closedToDeparture && r.stayDate === departure)) out.push(`Closed to departure on ${departure}`);
  const min = Math.max(0, ...rows.filter((r) => r.stayDate === arrival && r.minStay).map((r) => r.minStay!));
  if (min > nights.length) out.push(`Minimum stay is ${min} nights when arriving ${arrival}`);
  const max = Math.min(Infinity, ...rows.filter((r) => r.stayDate === arrival && r.maxStay).map((r) => r.maxStay!));
  if (max < nights.length) out.push(`Maximum stay is ${max} nights when arriving ${arrival}`);
  return out;
}

export const totals = (q: NightQuote[]) => {
  const roomCents = q.reduce((a, n) => a + n.rateCents, 0);
  const taxCents = q.reduce((a, n) => a + n.taxCents, 0);
  return { nights: q.length, roomCents, taxCents, totalCents: roomCents + taxCents };
};

