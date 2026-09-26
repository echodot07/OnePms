/**
 * Close day (night audit), shared by the button and the automatic nightly run:
 *  1. checks — arrivals/departures handled, cash drawers closed, no card
 *     payments stuck without an answer
 *  2. posts room + tax for every in-house guest (idempotent: a re-run
 *     never double-posts)
 *  3. writes a balanced accounting journal for the day
 *  4. batches the day's card payments for settlement (simulated)
 *  5. moves the business date forward
 * All in one transaction: it either all happens or none of it does.
 */
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";
import { writeAudit } from "../audit.js";
import { addDays } from "./dates.js";
import { postNights } from "./folio.js";
import { syncBlocks } from "./rooms.js";
import { adjustInventory } from "./stay.js";

export type AuditActor = { userId: string | null; system: string | null; ip?: string };

/** Pass the transaction when closing, so the checks see exactly what gets committed. */
export async function auditChecks(q: Db, propertyId: string, bd: string) {
  const guest = sql<string>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`;
  const arrivals = await q.select({ id: s.reservations.id, label: sql<string>`${guest} || ' · ' || ${s.reservations.confirmationNumber}` })
    .from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "confirmed"), lte(s.reservations.arrivalDate, bd)));
  const departures = await q.select({ id: s.reservations.id, label: sql<string>`${guest} || ' · ' || ${s.reservations.confirmationNumber}` })
    .from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "checked_in"), lte(s.reservations.departureDate, bd)));
  const drawers = await q.select({ id: s.cashShifts.id, label: sql<string>`${s.users.displayName} || ' · ' || ${s.cashShifts.drawerName}` })
    .from(s.cashShifts).innerJoin(s.users, eq(s.users.id, s.cashShifts.userId))
    .where(and(eq(s.cashShifts.propertyId, propertyId), isNull(s.cashShifts.closedAt)));
  const stuck = await q.select({ id: s.paymentTransactions.id, label: sql<string>`${s.paymentTransactions.type} || ' $' || to_char(${s.paymentTransactions.amountCents} / 100.0, 'FM999990.00') || ' ' || coalesce(${s.paymentTransactions.cardBrand}, '') || ' ' || coalesce(${s.paymentTransactions.cardLast4}, '')` })
    .from(s.paymentTransactions)
    .where(and(eq(s.paymentTransactions.propertyId, propertyId), inArray(s.paymentTransactions.status, ["pending", "unknown"])));
  return [
    { key: "arrivals", label: "Every arrival is checked in, cancelled or a no-show", ok: !arrivals.length, items: arrivals, link: "reservation" },
    { key: "departures", label: "Every departure is checked out or extended", ok: !departures.length, items: departures, link: "reservation" },
    { key: "drawers", label: "Every cash drawer is closed", ok: !drawers.length, items: drawers, link: null },
    { key: "payments", label: "No card payment is waiting for an answer", ok: !stuck.length, items: stuck, link: null },
  ];
}

export class AuditBlocked extends HttpError {
  constructor(public businessDate: string, public problems: { key: string; label: string; items: { label: string }[] }[]) {
    super(409, `Can't close ${businessDate}: ${problems.map((c) => c.label.toLowerCase()).join("; ")}.`);
  }
}

/** Arrivals that never came become no-shows (automatic run, owner setting). */
async function markNoShows(tx: Db, propertyId: string, bd: string, actor: AuditActor) {
  const due = await tx.select().from(s.reservations)
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.status, "confirmed"), lte(s.reservations.arrivalDate, bd))).for("update");
  for (const r of due) {
    const [room] = await tx.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")));
    if (room) {
      await adjustInventory(tx, propertyId, room.roomTypeId, room.startDate, room.endDate, -1);
      await tx.update(s.reservationRooms).set({ state: "cancelled" }).where(eq(s.reservationRooms.id, room.id));
    }
    await tx.update(s.reservations).set({ status: "no_show", version: r.version + 1, updatedAt: new Date() }).where(eq(s.reservations.id, r.id));
    await tx.insert(s.reservationEvents).values({ reservationId: r.id, eventType: "no_show", fromStatus: "confirmed", toStatus: "no_show", details: { automatic: true }, actorUserId: actor.userId, actorSystem: actor.system });
  }
  return due.length;
}

export async function closeDay(db: Db, propertyId: string, bd: string, actor: AuditActor, opts: { autoNoShow?: boolean } = {}) {
  return db.transaction(async (tx) => {
    // Lock the business date so two people (or the timer) can't close the same day.
    const [row] = await tx.select().from(s.businessDates).where(eq(s.businessDates.propertyId, propertyId)).for("update");
    if (!row || row.currentDate !== bd) throw new HttpError(409, "The business date just changed. Refresh and try again.");
    const noShows = opts.autoNoShow ? await markNoShows(tx, propertyId, bd, actor) : 0;
    const blocked = (await auditChecks(tx, propertyId, bd)).filter((c) => !c.ok);
    if (blocked.length) throw new AuditBlocked(bd, blocked);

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
    const settlement = await batchCards(tx, propertyId, bd);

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
      postedTonight: posted, journalLines: journal, cardBatchCents: settlement, autoNoShows: noShows,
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

/** Groups the day's approved card money into a settlement batch (simulated send to Shift4). */
async function batchCards(tx: Db, propertyId: string, bd: string) {
  const txns = await tx.select().from(s.paymentTransactions).where(and(
    eq(s.paymentTransactions.propertyId, propertyId), eq(s.paymentTransactions.businessDate, bd), eq(s.paymentTransactions.method, "card"),
    eq(s.paymentTransactions.status, "approved"), inArray(s.paymentTransactions.type, ["sale", "capture", "refund", "void"]), isNull(s.paymentTransactions.settlementBatchId),
  ));
  if (!txns.length) return 0;
  const total = txns.reduce((a, t) => a + (t.type === "refund" || t.type === "void" ? -t.amountCents : t.amountCents), 0);
  const [batch] = await tx.insert(s.settlementBatches).values({ propertyId, businessDate: bd, expectedTotalCents: total, status: "submitted", processorBatchId: `SIM-BATCH-${bd}` }).returning();
  await tx.update(s.paymentTransactions).set({ settlementBatchId: batch!.id }).where(inArray(s.paymentTransactions.id, txns.map((t) => t.id)));
  return total;
}
