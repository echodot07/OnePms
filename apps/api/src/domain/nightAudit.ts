/**
 * Close day (night audit), shared by the button and the automatic nightly run.
 * It always runs; nothing blocks it (owner's rule). Before posting it tidies up:
 *  0. arrivals that never checked in become no-shows (sent to the CRS/OTAs),
 *     guests who didn't check out stay one more night, open cash drawers are
 *     closed for the clerk (marked "not counted"). Card payments still waiting
 *     for an answer are listed in the summary for the morning.
 *  2. posts room + tax for every in-house guest (idempotent: a re-run
 *     never double-posts)
 *  3. writes a balanced accounting journal for the day
 *  4. batches the day's card payments for settlement (simulated until Shift4)
 *  5. moves the business date forward
 * All in one transaction: it either all happens or none of it does.
 */
import { and, desc, eq, gt, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";
import { writeAudit } from "../audit.js";
import { addDays, nightsBetween } from "./dates.js";
import { expectedCash, postNights } from "./folio.js";
import { syncBlocks } from "./rooms.js";
import { adjustInventory, nightlyRates } from "./stay.js";
import { queueCrs } from "./channels.js";
import { closeBatch } from "./settlement.js";
import { interfaceConfig } from "./interfaces.js";

export type AuditActor = { userId: string | null; system: string | null; ip?: string };

/** Pass the transaction when closing, so the checks see exactly what gets committed. */
export async function auditChecks(q: Db, propertyId: string, bd: string) {
  const guest = sql<string>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`;
  const arrivals = await q.select({ id: s.reservations.id, label: sql<string>`${guest} || ' · ' || ${s.reservations.confirmationNumber}` })
    .from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "confirmed"), eq(s.reservations.isTest, false), lte(s.reservations.arrivalDate, bd)));
  const departures = await q.select({ id: s.reservations.id, label: sql<string>`${guest} || ' · ' || ${s.reservations.confirmationNumber}` })
    .from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "checked_in"), lte(s.reservations.departureDate, bd)));
  const drawers = await q.select({ id: s.cashShifts.id, label: sql<string>`${s.users.displayName} || ' · ' || ${s.cashShifts.drawerName}` })
    .from(s.cashShifts).innerJoin(s.users, eq(s.users.id, s.cashShifts.userId))
    .where(and(eq(s.cashShifts.propertyId, propertyId), isNull(s.cashShifts.closedAt)));
  const stuck = await q.select({ id: s.paymentTransactions.id, label: sql<string>`${s.paymentTransactions.type} || ' $' || to_char(${s.paymentTransactions.amountCents} / 100.0, 'FM999990.00') || ' ' || coalesce(${s.paymentTransactions.cardBrand}, '') || ' ' || coalesce(${s.paymentTransactions.cardLast4}, '')` })
    .from(s.paymentTransactions)
    .where(and(eq(s.paymentTransactions.propertyId, propertyId), inArray(s.paymentTransactions.status, ["pending", "unknown"])));
  // None of these stop Close day any more: `then` says what Close day will do about it.
  return [
    { key: "arrivals", label: "Every arrival is checked in, cancelled or a no-show", ok: !arrivals.length, items: arrivals, link: "reservation",
      then: "Not checked in: Close day marks them no-show and tells the CRS / OTAs." },
    { key: "departures", label: "Every departure is checked out", ok: !departures.length, items: departures, link: "reservation",
      then: "Not checked out (or not paid): Close day keeps them one more night and posts tonight's room and tax." },
    { key: "drawers", label: "Every cash drawer is closed", ok: !drawers.length, items: drawers, link: null,
      then: "Close day closes open drawers for the clerk, marked \"not counted\". Count them in the morning." },
    { key: "payments", label: "No card payment is waiting for an answer", ok: !stuck.length, items: stuck, link: null,
      then: "Doesn't stop Close day. Check these on the Folios page." },
  ];
}

export class AuditBlocked extends HttpError {
  constructor(public businessDate: string, public problems: { key: string; label: string; items: { label: string }[] }[]) {
    super(409, `Can't close ${businessDate}: ${problems.map((c) => c.label.toLowerCase()).join("; ")}.`);
  }
}

/** Arrivals that never came become no-shows, and the CRS / OTAs are told. */
async function markNoShows(tx: Db, propertyId: string, bd: string, actor: AuditActor) {
  const due = await tx.select().from(s.reservations)
    // SHR mock test reservations are never made no-shows (nothing is sent for them either).
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "confirmed"), eq(s.reservations.isTest, false), lte(s.reservations.arrivalDate, bd))).for("update");
  for (const r of due) {
    const [room] = await tx.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")));
    if (room) {
      await adjustInventory(tx, propertyId, room.roomTypeId, room.startDate, room.endDate, -1);
      await tx.update(s.reservationRooms).set({ state: "cancelled" }).where(eq(s.reservationRooms.id, room.id));
    }
    await tx.update(s.reservations).set({ status: "no_show", version: r.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, r.id));
    await tx.insert(s.reservationEvents).values({ reservationId: r.id, eventType: "no_show", fromStatus: "confirmed", toStatus: "no_show", details: { automatic: true, by: "night_audit" }, actorUserId: actor.userId, actorSystem: actor.system ?? "night_audit" });
    await queueCrs(tx, propertyId, "res_no_show", {
      confirmationNumber: r.confirmationNumber, channel: r.channel, crsConfirmation: r.crsConfirmation, otaConfirmation: r.otaConfirmation, arrivalDate: r.arrivalDate, departureDate: r.departureDate, businessDate: bd,
      roomType: room ? (await tx.select({ code: s.roomTypes.code }).from(s.roomTypes).where(eq(s.roomTypes.id, room.roomTypeId)))[0]?.code ?? null : null,
    });
  }
  return due.length;
}

/** Drawers left open are closed for the clerk. Counted is set to expected and flagged "not counted". */
async function autoCloseDrawers(tx: Db, propertyId: string, bd: string, actor: AuditActor) {
  const open = await tx.select().from(s.cashShifts).where(and(eq(s.cashShifts.propertyId, propertyId), isNull(s.cashShifts.closedAt))).for("update");
  for (const sh of open) {
    const { expectedCents } = await expectedCash(tx, sh);
    const note = `Closed automatically by night audit (${bd}): not counted. Count the drawer and report any difference.`;
    await tx.update(s.cashShifts).set({
      closedAt: new Date(), closedBy: actor.userId, expectedCashCents: expectedCents, countedCashCents: expectedCents, varianceCents: 0, varianceNote: note,
    }).where(eq(s.cashShifts.id, sh.id));
    await writeAudit(tx, {
      propertyId, actorUserId: actor.userId, actorSystem: actor.system ?? "night_audit", action: "cash.shift_auto_closed", subjectType: "cash_shift", subjectId: sh.id,
      after: { expectedCents, drawer: sh.drawerName, clerkUserId: sh.userId, businessDate: bd, counted: false },
    });
  }
  return open.length;
}

/**
 * Guests still checked in on (or after) their departure date stay one more
 * night: departure moves to tomorrow, tonight is priced and posted. A future
 * arrival pre-assigned to the same room loses that room (it's still occupied).
 */
async function extendStayovers(tx: Db, propertyId: string, bd: string, actor: AuditActor) {
  const next = addDays(bd, 1);
  const due = await tx.select().from(s.reservations)
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "checked_in"), lte(s.reservations.departureDate, bd))).for("update");
  for (const r of due) {
    const [room] = await tx.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")));
    if (!room) continue;
    const added = nightsBetween(room.endDate, next);
    if (!added.length) continue;
    if (room.roomId) {
      const clash = await tx.select({ id: s.reservationRooms.id, reservationId: s.reservationRooms.reservationId }).from(s.reservationRooms)
        .where(and(eq(s.reservationRooms.roomId, room.roomId), eq(s.reservationRooms.state, "active"), ne(s.reservationRooms.id, room.id),
          lt(s.reservationRooms.startDate, next), gt(s.reservationRooms.endDate, room.endDate)));
      for (const c of clash) {
        await tx.update(s.reservationRooms).set({ roomId: null }).where(eq(s.reservationRooms.id, c.id));
        await tx.insert(s.reservationEvents).values({ reservationId: c.reservationId, eventType: "room_unassigned", fromStatus: null, toStatus: null,
          details: { automatic: true, reason: `The guest in this room didn't check out (night audit ${bd}). Pick another room.` }, actorUserId: actor.userId, actorSystem: actor.system ?? "night_audit" });
      }
    }
    try { await adjustInventory(tx, propertyId, room.roomTypeId, room.endDate, next, 1); }
    catch { await adjustInventory(tx, propertyId, room.roomTypeId, room.endDate, next, 1, { force: true }); }
    await tx.update(s.reservationRooms).set({ endDate: next }).where(eq(s.reservationRooms.id, room.id));
    const priced = r.rateOverrideCents != null ? added.map((date) => ({ date, rateCents: r.rateOverrideCents! })) : await nightlyRates(tx, propertyId, room.roomTypeId, added, room.ratePlanId);
    await tx.delete(s.reservationNightlyRates).where(and(eq(s.reservationNightlyRates.reservationRoomId, room.id), inArray(s.reservationNightlyRates.stayDate, added)));
    await tx.insert(s.reservationNightlyRates).values(priced.map((x) => ({ reservationRoomId: room.id, stayDate: x.date, amountCents: x.rateCents })));
    await tx.update(s.reservations).set({ departureDate: next, version: r.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, r.id));
    await tx.insert(s.reservationEvents).values({ reservationId: r.id, eventType: "extended", fromStatus: "checked_in", toStatus: "checked_in",
      details: { automatic: true, by: "night_audit", reason: "Not checked out at night audit", from: [r.arrivalDate, r.departureDate], to: [r.arrivalDate, next] }, actorUserId: actor.userId, actorSystem: actor.system ?? "night_audit" });
    await queueCrs(tx, propertyId, "res_modify", { confirmationNumber: r.confirmationNumber, channel: r.channel, departureDate: next, previousDepartureDate: r.departureDate, reason: "stayover" });
  }
  return due.length;
}

export async function closeDay(db: Db, propertyId: string, bd: string, actor: AuditActor, _opts: { autoNoShow?: boolean } = {}) {
  return db.transaction(async (tx) => {
    // Lock the business date so two people (or the timer) can't close the same day.
    const [row] = await tx.select().from(s.businessDates).where(eq(s.businessDates.propertyId, propertyId)).for("update");
    if (!row || row.currentDate !== bd) throw new HttpError(409, "The business date just changed. Refresh and try again.");
    // Nothing stops the audit: tidy up what used to block it.
    const noShows = await markNoShows(tx, propertyId, bd, actor);
    const drawersClosed = await autoCloseDrawers(tx, propertyId, bd, actor);
    const extended = await extendStayovers(tx, propertyId, bd, actor);
    const waitingPayments = ((await auditChecks(tx, propertyId, bd)).find((c) => c.key === "payments")?.items ?? []).map((i) => i.label);

    // Room and tax for tonight.
    const postActor = { propertyId, userId: actor.userId as string };
    const inHouse = await tx.select({ id: s.reservations.id }).from(s.reservations)
      .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "checked_in")));
    let posted = { nights: 0, roomCents: 0, taxCents: 0 };
    for (const r of inHouse) {
      const p = await postNights(tx, postActor, r.id, addDays(bd, 1), bd, "night_audit");
      posted = { nights: posted.nights + p.nights, roomCents: posted.roomCents + p.roomCents, taxCents: posted.taxCents + p.taxCents };
    }

    const journal = await writeJournal(tx, propertyId, bd);
    const settlement = await batchCards(tx, propertyId, bd, actor.userId ?? null);

    // Day totals (everything posted with this business date, not only tonight's run).
    const [day] = await tx.select({
      room: sql<number>`coalesce(sum(case when ${s.folioEntries.transactionCode} = 'RM' then ${s.folioEntries.amountCents} end), 0)::bigint`,
      tax: sql<number>`coalesce(sum(case when ${s.folioEntries.kind} = 'tax' or (${s.folioEntries.kind} = 'reversal' and ${s.folioEntries.transactionCode} like 'TAX-%') then ${s.folioEntries.amountCents} end), 0)::bigint`,
      fees: sql<number>`coalesce(sum(case when ${s.folioEntries.kind} = 'incidental' then ${s.folioEntries.amountCents} end), 0)::bigint`,
      payments: sql<number>`coalesce(-sum(case when ${s.folioEntries.transactionCode} like 'PMT-%' then ${s.folioEntries.amountCents} end), 0)::bigint`,
    }).from(s.folioEntries).where(and(eq(s.folioEntries.propertyId, propertyId), eq(s.folioEntries.businessDate, bd)));
    const [rooms] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.rooms).where(and(eq(s.rooms.propertyId, propertyId), eq(s.rooms.isActive, true)));
    const occupied = inHouse.length;
    const roomRevenue = Number(day?.room ?? 0);
    const summary = {
      occupiedRooms: occupied, totalRooms: rooms?.n ?? 0,
      occupancyPercent: rooms?.n ? Math.round((occupied / rooms.n) * 10000) / 100 : 0,
      roomRevenueCents: roomRevenue, taxCents: Number(day?.tax ?? 0), feesCents: Number(day?.fees ?? 0), paymentsCents: Number(day?.payments ?? 0),
      adrCents: occupied ? Math.round(roomRevenue / occupied) : 0,
      postedTonight: posted, journalLines: journal, cardBatchCents: settlement, cardBatchCheck: settlement ? await batchCheck(tx, propertyId, bd) : null, autoNoShows: noShows,
      autoExtended: extended, drawersAutoClosed: drawersClosed, paymentsWaiting: waitingPayments,
    };

    const values = {
      propertyId, businessDate: bd, status: "completed" as const, mode: actor.system === "auto_close" ? "automatic" : "manual",
      startedBy: actor.userId, startedAt: new Date(), completedAt: new Date(), summary,
    };
    // A "blocked" row from an earlier automatic try becomes "completed".
    await tx.insert(s.nightAudits).values(values).onConflictDoUpdate({ target: [s.nightAudits.propertyId, s.nightAudits.businessDate], set: values });
    const next = addDays(bd, 1);
    await tx.update(s.businessDates).set({ currentDate: next, updatedAt: new Date() }).where(eq(s.businessDates.propertyId, propertyId));
    await syncBlocks(tx, propertyId, next);
    await writeAudit(tx, {
      propertyId, actorUserId: actor.userId, ...(actor.system ? { actorSystem: actor.system } : {}), action: "night_audit.day_closed",
      subjectType: "business_date", subjectId: bd, after: { closed: bd, newBusinessDate: next, ...summary }, ...(actor.ip ? { ipAddress: actor.ip } : {}),
    });
    return { closed: bd, businessDate: next, summary };
  });
}

/**
 * One balanced journal entry for the day, built from folio entries (by
 * transaction code) and deposit holds/returns (not on any folio).
 */
async function writeJournal(tx: Db, propertyId: string, bd: string) {
  const net = new Map<string, number>(); // account id → debit − credit
  const add = (acct: string, debitMinusCredit: number) => net.set(acct, (net.get(acct) ?? 0) + debitMinusCredit);

  const codes = await tx.select().from(s.transactionCodes).where(eq(s.transactionCodes.propertyId, propertyId));
  const byCode = new Map(codes.map((c) => [c.code, c]));
  const sums = await tx.select({ code: s.folioEntries.transactionCode, total: sql<number>`sum(${s.folioEntries.amountCents})::bigint` })
    .from(s.folioEntries).where(and(eq(s.folioEntries.propertyId, propertyId), eq(s.folioEntries.businessDate, bd))).groupBy(s.folioEntries.transactionCode);
  for (const { code, total } of sums) {
    const c = byCode.get(code);
    if (!c) throw new HttpError(500, `Transaction code ${code} has no accounts set up`);
    const amt = Number(total);
    add(c.debitAccountId, amt);
    add(c.creditAccountId, -amt);
  }

  const accts = new Map((await tx.select().from(s.glAccounts).where(eq(s.glAccounts.propertyId, propertyId))).map((a) => [a.code, a.id]));
  const moneyAcct = (method: string) => accts.get(method === "cash" ? "1010" : method === "check" ? "1030" : "1020")!;
  const deps = await tx.select({ kind: s.depositTransactions.kind, amount: s.depositTransactions.amountCents, method: s.paymentTransactions.method })
    .from(s.depositTransactions).innerJoin(s.paymentTransactions, eq(s.paymentTransactions.id, s.depositTransactions.paymentTransactionId))
    .innerJoin(s.securityDeposits, eq(s.securityDeposits.id, s.depositTransactions.securityDepositId))
    .where(and(eq(s.securityDeposits.propertyId, propertyId), eq(s.depositTransactions.businessDate, bd), inArray(s.depositTransactions.kind, ["hold", "return"]),
      // Card holds (authorize-only) and their release move no money.
      inArray(s.paymentTransactions.type, ["sale", "cash", "refund"])));
  for (const d of deps) {
    // hold (+): debit cash/card, credit deposits held. return (−): the opposite.
    add(moneyAcct(d.method), d.amount);
    add(accts.get("2200")!, -d.amount);
  }

  const lines = [...net.entries()].filter(([, v]) => v !== 0);
  if (!lines.length) return 0;
  const [je] = await tx.insert(s.journalEntries).values({ propertyId, businessDate: bd, source: "night_audit", sourceRef: `audit:${bd}`, memo: `Night audit ${bd}` })
    .onConflictDoNothing().returning();
  if (!je) return 0; // already written for this date
  await tx.insert(s.journalLines).values(lines.map(([glAccountId, v]) => ({ journalEntryId: je.id, glAccountId, debitCents: v > 0 ? v : 0, creditCents: v < 0 ? -v : 0 })));
  return lines.length;
}

/** Groups the day's approved card money into a settlement batch (unless the hotel closes batches by hand). */
async function batchCards(tx: Db, propertyId: string, bd: string, userId: string | null) {
  const cfg = await interfaceConfig(tx, propertyId, "settlement");
  if (!cfg.settings.closeBatchAtNightAudit) return 0;
  const batch = await closeBatch(tx, propertyId, bd, userId);
  return batch?.expectedTotalCents ?? 0;
}

/** The last batch night audit closed for this date: matched or held. */
async function batchCheck(tx: Db, propertyId: string, bd: string) {
  const [b] = await tx.select({ n: s.settlementBatches.pmsBatchNumber, status: s.settlementBatches.status, check: s.settlementBatches.matchCheck }).from(s.settlementBatches)
    .where(and(eq(s.settlementBatches.propertyId, propertyId), eq(s.settlementBatches.businessDate, bd))).orderBy(desc(s.settlementBatches.createdAt)).limit(1);
  if (!b) return null;
  const c = b.check as { ok: boolean; problems: unknown[]; differenceCents: number } | null;
  return { batch: b.n, status: b.status, matched: c?.ok ?? null, problems: c?.problems.length ?? 0, differenceCents: c?.differenceCents ?? 0 };
}
