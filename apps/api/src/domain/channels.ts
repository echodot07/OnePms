/**
 * Channel (OTA) rates and the CRS change queue.
 *
 * Expedia and Booking.com each get a nightly, weekly and monthly rate that
 * FOLLOWS the hotel's own rate (BAR, WEEKLY, MONTHLY) plus or minus a
 * percent or amount. Change the hotel's weekly price and both weekly OTA
 * rates change with it; nobody retypes prices.
 *
 * Every price or availability change is written to the CRS outbox
 * (crs_messages, "queued"). SHR Windsurfer isn't connected yet, so the
 * messages wait there and are sent once SHR gives us the interface; the
 * top bar shows the CRS as offline until then.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";

export const CHANNEL_RATES = [
  { code: "EXP-NIGHT", name: "Expedia Nightly", parent: "BAR", channel: "expedia" },
  { code: "EXP-WEEK", name: "Expedia Weekly", parent: "WEEKLY", channel: "expedia" },
  { code: "EXP-MONTH", name: "Expedia Monthly", parent: "MONTHLY", channel: "expedia" },
  { code: "BKG-NIGHT", name: "Booking.com Nightly", parent: "BAR", channel: "booking_com" },
  { code: "BKG-WEEK", name: "Booking.com Weekly", parent: "WEEKLY", channel: "booking_com" },
  { code: "BKG-MONTH", name: "Booking.com Monthly", parent: "MONTHLY", channel: "booking_com" },
] as const;

/** Parent price → linked price: ± percent, then ± amount, never below 0. */
export const derivePrice = (parentCents: number, percent: number | null, amountCents: number | null) =>
  Math.max(0, Math.round((parentCents * (100 + (percent ?? 0))) / 100) + (amountCents ?? 0));

/** Adds the six channel rates to a hotel that doesn't have them yet (safe to run every start). */
export async function ensureChannelRatePlans(db: Db, propertyId: string) {
  const plans = await db.select().from(s.ratePlans).where(eq(s.ratePlans.propertyId, propertyId));
  const byCode = new Map(plans.map((p) => [p.code, p]));
  let added = 0;
  for (const [i, c] of CHANNEL_RATES.entries()) {
    const parent = byCode.get(c.parent);
    if (byCode.has(c.code) || !parent) continue;
    await db.insert(s.ratePlans).values({
      propertyId, code: c.code, name: c.name, parentRatePlanId: parent.id, derivedPercent: 0, derivedAmountCents: 0,
      isPublic: false, autoSelect: false, minNights: parent.minNights, maxNights: parent.maxNights, priceUnit: parent.priceUnit, sortOrder: 100 + i,
    }).onConflictDoNothing();
    added++;
  }
  return added;
}

export type OutboundType = "ari_rate" | "ari_avail" | "ari_restriction" | "res_no_show" | "res_modify";

/**
 * One change for the CRS, kept in the outbox (crs_messages) until the
 * background sender delivers it. Never sent inline with a front desk action.
 */
export async function queueCrs(tx: Db, propertyId: string, messageType: OutboundType, payload: Record<string, unknown>) {
  await tx.insert(s.crsMessages).values({
    propertyId, direction: "outbound", messageType, operation: messageType, externalMessageId: `onepms-${randomUUID()}`, status: "queued", payload, mode: "simulate",
  });
}

/**
 * Sellable rooms changed for a room type (booking, cancellation, date
 * change, room move, out of order). One waiting message per room type,
 * widened to cover every changed night: the sender publishes the current
 * counts for those dates, so nothing is lost when changes are merged.
 */
export async function queueInventoryChange(tx: Db, propertyId: string, roomTypeId: string, from: string, to: string, reason: string) {
  const [q] = await tx.select().from(s.crsMessages).where(and(
    eq(s.crsMessages.propertyId, propertyId), eq(s.crsMessages.direction, "outbound"), eq(s.crsMessages.messageType, "ari_avail"),
    eq(s.crsMessages.status, "queued"), sql`${s.crsMessages.payload}->>'roomTypeId' = ${roomTypeId}`,
  )).limit(1).for("update");
  if (!q) return queueCrs(tx, propertyId, "ari_avail", { roomTypeId, from, to, reasons: [reason] });
  const p = q.payload as { from: string; to: string; reasons?: string[] };
  const reasons = [...new Set([...(p.reasons ?? []), reason])].slice(0, 20);
  await tx.update(s.crsMessages).set({ payload: { ...p, from: from < p.from ? from : p.from, to: to > p.to ? to : p.to, reasons }, updatedAt: new Date() })
    .where(and(eq(s.crsMessages.id, q.id), eq(s.crsMessages.status, "queued")));
}

/**
 * A rate changed: queue its prices and the prices of every rate that
 * follows it (so the OTA weekly rate goes out when the weekly rate moves).
 */
export async function queueRateChange(tx: Db, propertyId: string, ratePlanId: string, extra: Record<string, unknown> = {}) {
  const plans = await tx.select().from(s.ratePlans).where(eq(s.ratePlans.propertyId, propertyId));
  const plan = plans.find((p) => p.id === ratePlanId);
  if (!plan) return;
  const root = plan.parentRatePlanId ? plans.find((p) => p.id === plan.parentRatePlanId) ?? plan : plan;
  const affected = [root, ...plans.filter((p) => p.parentRatePlanId === root.id)];
  const prices = await tx.select({ plan: s.ratePlanPrices.ratePlanId, cents: s.ratePlanPrices.nightlyCents, type: s.roomTypes.code }).from(s.ratePlanPrices)
    .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.ratePlanPrices.roomTypeId)).where(eq(s.ratePlanPrices.ratePlanId, root.id));
  for (const p of affected) {
    const channel = CHANNEL_RATES.find((c) => c.code === p.code)?.channel ?? null;
    await queueCrs(tx, propertyId, "ari_rate", {
      ratePlan: p.code, channel, ...extra,
      nightlyByRoomType: Object.fromEntries(prices.map((x) => [x.type, p.id === root.id ? x.cents : derivePrice(x.cents, p.derivedPercent, p.derivedAmountCents)])),
    });
  }
}

/**
 * Someone typed prices on a linked rate by hand: it stops following its
 * parent. Its current prices (standard and by date) are copied in first, so
 * nothing changes except that it no longer moves with the parent.
 */
export async function unlinkRatePlan(tx: Db, propertyId: string, plan: typeof s.ratePlans.$inferSelect, userId: string | null) {
  if (!plan.parentRatePlanId) return null;
  const [parent] = await tx.select().from(s.ratePlans).where(eq(s.ratePlans.id, plan.parentRatePlanId));
  const d = (c: number) => derivePrice(c, plan.derivedPercent, plan.derivedAmountCents);
  const base = await tx.select().from(s.ratePlanPrices).where(eq(s.ratePlanPrices.ratePlanId, plan.parentRatePlanId));
  await tx.delete(s.ratePlanPrices).where(eq(s.ratePlanPrices.ratePlanId, plan.id));
  if (base.length) await tx.insert(s.ratePlanPrices).values(base.map((b) => ({ ratePlanId: plan.id, roomTypeId: b.roomTypeId, nightlyCents: d(b.nightlyCents), updatedBy: userId })));
  const daily = await tx.select().from(s.dailyRates).where(eq(s.dailyRates.ratePlanId, plan.parentRatePlanId));
  await tx.delete(s.dailyRates).where(eq(s.dailyRates.ratePlanId, plan.id));
  for (let i = 0; i < daily.length; i += 500) {
    await tx.insert(s.dailyRates).values(daily.slice(i, i + 500).map((x) => ({ propertyId, ratePlanId: plan.id, roomTypeId: x.roomTypeId, stayDate: x.stayDate, amountCents: d(x.amountCents), updatedBy: userId })));
  }
  await tx.update(s.ratePlans).set({ parentRatePlanId: null, derivedPercent: null, derivedAmountCents: null }).where(eq(s.ratePlans.id, plan.id));
  return parent?.code ?? "its original rate";
}

/** Rooms blocked / unblocked: the room type's availability changes on these dates. */
export async function queueAvailabilityChange(tx: Db, propertyId: string, roomId: string, start: string, end: string, change: "blocked" | "unblocked") {
  const [r] = await tx.select({ number: s.rooms.number, type: s.roomTypes.code }).from(s.rooms).innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId)).where(eq(s.rooms.id, roomId));
  if (r) await queueCrs(tx, propertyId, "ari_avail", { roomType: r.type, room: r.number, from: start, to: end, start, end, change, reasons: [change] });
}

/** For the top bar light: green only when a real SHR environment (UAT / production) is on and healthy. */
export async function crsStatus(db: Db, propertyId: string) {
  const waiting = await db.select({ id: s.crsMessages.id }).from(s.crsMessages)
    .where(and(eq(s.crsMessages.propertyId, propertyId), eq(s.crsMessages.direction, "outbound"), inArray(s.crsMessages.status, ["queued", "failed_retrying"]), eq(s.crsMessages.isTest, false)));
  const [c] = await db.select().from(s.integrationConnections).where(and(eq(s.integrationConnections.propertyId, propertyId), eq(s.integrationConnections.integration, "shr_htng")));
  const env = c?.enabled ? c.environment : "disabled";
  // Online only when SHR itself has answered in this environment: set up, a success since the last error, and not failing.
  const real = env === "uat" || env === "production";
  const setUp = !!(c?.endpoint && c.username && c.passwordEnc);
  const answered = !!c?.lastSuccessAt && (!c.lastErrorAt || c.lastSuccessAt >= c.lastErrorAt);
  const live = real && setUp && answered && (c?.consecutiveFailures ?? 0) < 3;
  const why = !setUp ? "Enter the endpoint, username and password SHR gave you, then Test Connection." : !c?.lastSuccessAt ? "Not tested yet: press Test Connection." : "SHR isn't answering; changes are kept and retried.";
  const note = env === "production" ? (live ? "Live: reservations and ARI are exchanged with SHR." : `Production: ${why}`)
    : env === "uat" ? (live ? "Connected to SHR's UAT (test) environment. Your current PMS stays live." : `SHR UAT not connected. ${why}`)
    : env === "mock" ? "Mock mode: only fake SHR messages. Real changes wait until SHR is connected."
    : env === "shadow" ? "Shadow mode: SHR messages are checked, nothing is saved or sent. Your current PMS stays live."
    : "Not connected yet. Changes are kept and sent once SHR provides the interface and credentials.";
  return { crs: "SHR Windsurfer", connected: live, environment: env, status: live ? "online" as const : "offline" as const, waiting: waiting.length, note };
}
