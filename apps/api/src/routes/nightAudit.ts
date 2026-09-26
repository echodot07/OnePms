/**
 * Close day (night audit):
 *  1. checks — arrivals/departures handled, cash drawers closed, no card
 *     payments stuck without an answer
 *  2. posts room + tax for every in-house guest (idempotent: a re-run
 *     never double-posts)
 *  3. writes a balanced accounting journal for the day
 *  4. batches the day's card payments for settlement (simulated)
 *  5. moves the business date forward
 * All in one transaction: it either all happens or none of it does.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays } from "../domain/dates.js";
import { postNights } from "../domain/folio.js";
import { syncBlocks } from "../domain/rooms.js";

export const nightAuditRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  /** Pass the transaction when closing, so the checks see exactly what gets committed. */
  const checks = async (q: Db, propertyId: string, bd: string) => {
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
  };

  const bdOf = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };

  app.get("/night-audit", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    const history = await db.select().from(s.nightAudits).where(eq(s.nightAudits.propertyId, auth.propertyId)).orderBy(desc(s.nightAudits.businessDate)).limit(14);
    const [inHouse] = await db.select({ n: sql<number>`count(*)::int` }).from(s.reservations).where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.status, "checked_in")));
    return { businessDate: bd, checks: await checks(db, auth.propertyId, bd), history, inHouse: inHouse?.n ?? 0 };
  });

  app.post("/night-audit/close-day", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    return db.transaction(async (tx) => {
      // Lock the business date so two people can't close the same day.
      const [row] = await tx.select().from(s.businessDates).where(eq(s.businessDates.propertyId, auth.propertyId)).for("update");
      if (!row || row.currentDate !== bd) throw new HttpError(409, "The business date just changed. Refresh and try again.");
      const blocked = (await checks(tx, auth.propertyId, bd)).filter((c) => !c.ok);
      if (blocked.length) throw new HttpError(409, `Can't close ${bd}: ${blocked.map((c) => c.label.toLowerCase()).join("; ")}.`);

      // 2. Room and tax for tonight.
      const actor = { propertyId: auth.propertyId, userId: auth.user.id };
      const inHouse = await tx.select({ id: s.reservations.id }).from(s.reservations)
        .where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.status, "checked_in")));
      let posted = { nights: 0, roomCents: 0, taxCents: 0 };
      for (const r of inHouse) {
        const p = await postNights(tx, actor, r.id, addDays(bd, 1), bd, "night_audit");
        posted = { nights: posted.nights + p.nights, roomCents: posted.roomCents + p.roomCents, taxCents: posted.taxCents + p.taxCents };
      }

      // 3. Accounting journal and 4. card settlement.
      const journal = await writeJournal(tx, auth.propertyId, bd);
      const settlement = await batchCards(tx, auth.propertyId, bd);

      // Day totals (everything posted with this business date, not only tonight's run).
      const [day] = await tx.select({
        room: sql<number>`coalesce(sum(case when ${s.folioEntries.transactionCode} = 'RM' then ${s.folioEntries.amountCents} end), 0)::bigint`,
        tax: sql<number>`coalesce(sum(case when ${s.folioEntries.kind} = 'tax' or (${s.folioEntries.kind} = 'reversal' and ${s.folioEntries.transactionCode} like 'TAX-%') then ${s.folioEntries.amountCents} end), 0)::bigint`,
        fees: sql<number>`coalesce(sum(case when ${s.folioEntries.kind} = 'incidental' then ${s.folioEntries.amountCents} end), 0)::bigint`,
        payments: sql<number>`coalesce(-sum(case when ${s.folioEntries.transactionCode} like 'PMT-%' then ${s.folioEntries.amountCents} end), 0)::bigint`,
      }).from(s.folioEntries).where(and(eq(s.folioEntries.propertyId, auth.propertyId), eq(s.folioEntries.businessDate, bd)));
      const [rooms] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.rooms).where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)));
      const occupied = inHouse.length;
      const roomRevenue = Number(day?.room ?? 0);
      const summary = {
        occupiedRooms: occupied, totalRooms: rooms?.n ?? 0,
        occupancyPercent: rooms?.n ? Math.round((occupied / rooms.n) * 10000) / 100 : 0,
        roomRevenueCents: roomRevenue, taxCents: Number(day?.tax ?? 0), feesCents: Number(day?.fees ?? 0), paymentsCents: Number(day?.payments ?? 0),
        adrCents: occupied ? Math.round(roomRevenue / occupied) : 0,
        postedTonight: posted, journalLines: journal, cardBatchCents: settlement,
      };

      await tx.insert(s.nightAudits).values({
        propertyId: auth.propertyId, businessDate: bd, status: "completed", mode: "manual", startedBy: auth.user.id,
        startedAt: new Date(), completedAt: new Date(), summary,
      });
      const next = addDays(bd, 1);
      await tx.update(s.businessDates).set({ currentDate: next, updatedAt: new Date() }).where(eq(s.businessDates.propertyId, auth.propertyId));
      await syncBlocks(tx, auth.propertyId, next);
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "night_audit.day_closed", subjectType: "business_date", subjectId: bd, after: { closed: bd, newBusinessDate: next, ...summary }, ipAddress: req.ip });
      return { closed: bd, businessDate: next, summary };
    });
  });
};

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
