/**
 * Card settlement: groups approved card money into batches, and compares
 * OnePMS totals with what the processor and the bank report.
 *
 * Batch totals: sales + captures, minus refunds, minus voids of sales or
 * captures. Releasing a card hold (void of an authorization) moves no
 * money, so it isn't counted.
 *
 * Reconciliation only records numbers and differences. It never changes a
 * payment, folio or journal.
 */
import { and, eq, inArray, isNull, lte, max, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";

const parent = alias(s.paymentTransactions, "parent");

/** Unbatched approved card transactions up to a business date, with how each one counts. */
export async function unbatched(db: Db, propertyId: string, upTo: string) {
  const rows = await db.select({ t: s.paymentTransactions, parentType: parent.type }).from(s.paymentTransactions)
    .leftJoin(parent, eq(parent.id, s.paymentTransactions.parentTransactionId))
    .where(and(
      eq(s.paymentTransactions.propertyId, propertyId), lte(s.paymentTransactions.businessDate, upTo), eq(s.paymentTransactions.method, "card"),
      eq(s.paymentTransactions.status, "approved"), inArray(s.paymentTransactions.type, ["sale", "capture", "refund", "void"]), isNull(s.paymentTransactions.settlementBatchId),
    ));
  return rows.filter((r) => r.t.type !== "void" || r.parentType !== "authorization").map((r) => r.t);
}

export function batchTotals(txns: { type: string; amountCents: number }[]) {
  const gross = txns.filter((t) => t.type === "sale" || t.type === "capture").reduce((a, t) => a + t.amountCents, 0);
  const refunds = txns.filter((t) => t.type === "refund").reduce((a, t) => a + t.amountCents, 0);
  const voids = txns.filter((t) => t.type === "void").reduce((a, t) => a + t.amountCents, 0);
  return { gross, refunds, voids, net: gross - refunds - voids, count: txns.length };
}

type Txn = typeof s.paymentTransactions.$inferSelect;

/**
 * Before a batch settles, every card transaction in it must match what was
 * posted in OnePMS:
 * - guest folio payments: the folio line(s) linked to it carry the same
 *   amount (sale/capture as a credit, refund/void as a debit);
 * - security deposits: the deposit record linked to it has the same amount.
 * Totals are shown side by side: card net = folio card net + deposit net.
 */
export async function matchCheck(db: Db, txns: Txn[]) {
  const ids = txns.map((t) => t.id);
  const folio = ids.length ? await db.select({ id: s.folioEntries.paymentTransactionId, cents: sql<number>`sum(${s.folioEntries.amountCents})::bigint` }).from(s.folioEntries)
    .where(inArray(s.folioEntries.paymentTransactionId, ids)).groupBy(s.folioEntries.paymentTransactionId) : [];
  const deposit = ids.length ? await db.select({ id: s.depositTransactions.paymentTransactionId, cents: sql<number>`sum(${s.depositTransactions.amountCents})::bigint` }).from(s.depositTransactions)
    .where(inArray(s.depositTransactions.paymentTransactionId, ids)).groupBy(s.depositTransactions.paymentTransactionId) : [];
  const onFolio = new Map(folio.map((r) => [r.id!, Number(r.cents)]));
  const onDeposit = new Map(deposit.map((r) => [r.id!, Number(r.cents)]));
  const card = (t: Txn) => `${t.cardBrand ?? "Card"} ••${t.cardLast4 ?? "????"}`;
  const problems: { paymentId: string; type: string; purpose: string; businessDate: string; card: string; amountCents: number; expectedCents: number; foundCents: number | null; reason: string }[] = [];
  let folioNet = 0, depositNet = 0;
  for (const t of txns) {
    const moneyIn = t.type === "sale" || t.type === "capture";
    if (t.purpose === "deposit") {
      const found = onDeposit.get(t.id);
      if (found != null) depositNet += moneyIn ? Math.abs(found) : -Math.abs(found);
      if (found == null || Math.abs(found) !== t.amountCents) {
        problems.push({ paymentId: t.id, type: t.type, purpose: t.purpose, businessDate: t.businessDate, card: card(t), amountCents: t.amountCents, expectedCents: t.amountCents, foundCents: found ?? null,
          reason: found == null ? "Card deposit transaction has no deposit record" : "Deposit record amount differs from the card transaction" });
      }
      continue;
    }
    const expected = moneyIn ? -t.amountCents : t.amountCents;
    const found = onFolio.get(t.id);
    if (found != null) folioNet -= found;
    if (found !== expected) {
      problems.push({ paymentId: t.id, type: t.type, purpose: t.purpose, businessDate: t.businessDate, card: card(t), amountCents: t.amountCents, expectedCents: expected, foundCents: found ?? null,
        reason: found == null ? "Card transaction isn't posted on any folio" : "Folio amount differs from the card transaction" });
    }
  }
  const cardNet = batchTotals(txns).net;
  return { ok: problems.length === 0 && cardNet === folioNet + depositNet, checkedAt: new Date().toISOString(), transactions: txns.length, cardNetCents: cardNet, folioNetCents: folioNet, depositNetCents: depositNet, differenceCents: cardNet - folioNet - depositNet, problems };
}

/**
 * Closes a batch now. In simulation the "processor" settles it at once
 * with the same total (labelled Test mode). With a real Shift4 connection
 * the batch waits as "submitted" until Shift4 confirms it.
 */
export async function closeBatch(tx: Db, propertyId: string, bd: string, userId: string | null) {
  const txns = await unbatched(tx, propertyId, bd);
  if (!txns.length) return null;
  const t = batchTotals(txns);
  const check = await matchCheck(tx, txns);
  const mode = txns.some((x) => x.mode !== "simulate") ? txns.find((x) => x.mode !== "simulate")!.mode : "simulate";
  const [m] = await tx.select({ n: max(s.settlementBatches.pmsBatchNumber) }).from(s.settlementBatches).where(eq(s.settlementBatches.propertyId, propertyId));
  const n = (m?.n ?? 0) + 1;
  const sim = mode === "simulate";
  // Numbers don't match: the batch is closed but held (not settled) until a manager checks it.
  const held = !check.ok;
  const [batch] = await tx.insert(s.settlementBatches).values({
    propertyId, pmsBatchNumber: n, businessDate: bd, expectedTotalCents: t.net, grossSalesCents: t.gross, refundsCents: t.refunds, voidsCents: t.voids,
    transactionCount: t.count, status: held ? "held" : sim ? "settled" : "submitted", mode, processorBatchId: sim && !held ? `SIM-${bd.replace(/-/g, "")}-${n}` : null,
    processorTotalCents: sim && !held ? t.net : null, closedBy: userId, closedAt: new Date(), settledAt: sim && !held ? new Date() : null, matchCheck: check,
  }).returning();
  if (held) {
    await tx.insert(s.notifications).values({
      propertyId, audiencePermission: "settlement.view", severity: "critical", title: `Card batch ${n} held: numbers don't match`,
      body: `${check.problems.length} card transaction(s) don't match the folios/deposits (difference ${(check.differenceCents / 100).toFixed(2)}). Open Settlement → Batches.`,
      linkPath: `#/settlement/batches?open=${batch!.id}`,
    });
  }
  await tx.update(s.paymentTransactions).set({ settlementBatchId: batch!.id }).where(inArray(s.paymentTransactions.id, txns.map((x) => x.id)));
  return batch!;
}

/**
 * A held batch ("held"): check again after fixing, or settle anyway with
 * a reason. Settling sends it on like any batch (simulation: settled now;
 * real Shift4: submitted until Shift4 confirms).
 */
export async function releaseBatch(tx: Db, batch: typeof s.settlementBatches.$inferSelect, o: { force: boolean }) {
  const txns = await tx.select().from(s.paymentTransactions).where(eq(s.paymentTransactions.settlementBatchId, batch.id));
  const check = await matchCheck(tx, txns);
  if (!check.ok && !o.force) {
    await tx.update(s.settlementBatches).set({ matchCheck: check }).where(eq(s.settlementBatches.id, batch.id));
    return { released: false, check };
  }
  const sim = batch.mode === "simulate";
  await tx.update(s.settlementBatches).set({
    matchCheck: { ...check, ...(o.force && !check.ok ? { settledAnyway: true } : {}) }, status: sim ? "settled" : "submitted",
    processorBatchId: sim ? `SIM-${batch.businessDate.replace(/-/g, "")}-${batch.pmsBatchNumber}` : batch.processorBatchId,
    processorTotalCents: sim ? batch.expectedTotalCents : batch.processorTotalCents, settledAt: sim ? new Date() : null,
  }).where(eq(s.settlementBatches.id, batch.id));
  return { released: true, check };
}

/** Per business date: card money in the PMS vs batches vs processor vs bank. */
export async function reconciliation(db: Db, propertyId: string, from: string, to: string) {
  const pms = await db.execute(sql`
    select pt.business_date as d,
      coalesce(sum(case when pt.type in ('sale','capture') then pt.amount_cents end),0)::bigint as gross,
      coalesce(sum(case when pt.type = 'refund' then pt.amount_cents end),0)::bigint as refunds,
      coalesce(sum(case when pt.type = 'void' and p.type in ('sale','capture') then pt.amount_cents end),0)::bigint as voids,
      count(*) filter (where pt.settlement_batch_id is null and not (pt.type = 'void' and p.type = 'authorization'))::int as unbatched
    from payment_transactions pt left join payment_transactions p on p.id = pt.parent_transaction_id
    where pt.property_id = ${propertyId} and pt.method = 'card' and pt.status = 'approved'
      and pt.type in ('sale','capture','refund','void') and pt.business_date between ${from} and ${to}
    group by pt.business_date`);
  const folio = await db.execute(sql`
    select business_date as d, coalesce(-sum(amount_cents),0)::bigint as card
    from folio_entries where property_id = ${propertyId} and transaction_code = 'PMT-CARD' and business_date between ${from} and ${to}
    group by business_date`);
  const batches = await db.select().from(s.settlementBatches).where(and(eq(s.settlementBatches.propertyId, propertyId), sql`${s.settlementBatches.businessDate} between ${from} and ${to}`));
  const audits = await db.select({ d: s.nightAudits.businessDate, summary: s.nightAudits.summary }).from(s.nightAudits)
    .where(and(eq(s.nightAudits.propertyId, propertyId), eq(s.nightAudits.status, "completed"), sql`${s.nightAudits.businessDate} between ${from} and ${to}`));
  const rows = (r: any) => (Array.isArray(r) ? r : r.rows) as any[];
  const days = new Set<string>([...rows(pms).map((r) => String(r.d).slice(0, 10)), ...batches.map((b) => b.businessDate), ...audits.map((a) => a.d)]);
  return [...days].sort().map((d) => {
    const p = rows(pms).find((r) => String(r.d).slice(0, 10) === d);
    const f = rows(folio).find((r) => String(r.d).slice(0, 10) === d);
    const bs = batches.filter((b) => b.businessDate === d);
    const audit = audits.find((a) => a.d === d);
    const pmsNet = Number(p?.gross ?? 0) - Number(p?.refunds ?? 0) - Number(p?.voids ?? 0);
    const batchTotal = bs.reduce((a, b) => a + b.expectedTotalCents, 0);
    const processor = bs.every((b) => b.processorTotalCents != null) && bs.length ? bs.reduce((a, b) => a + (b.processorTotalCents ?? 0), 0) : null;
    const bank = bs.every((b) => b.bankDepositCents != null) && bs.length ? bs.reduce((a, b) => a + (b.bankDepositCents ?? 0), 0) : null;
    const auditBatch = audit ? Number((audit.summary as any)?.cardBatchCents ?? 0) : null;
    return {
      businessDate: d, closed: !!audit, gross: Number(p?.gross ?? 0), refunds: Number(p?.refunds ?? 0), voids: Number(p?.voids ?? 0), pmsNet,
      folioCardPayments: Number(f?.card ?? 0), unbatched: Number(p?.unbatched ?? 0), batches: bs.map((b) => b.pmsBatchNumber), batchTotal,
      nightAuditBatch: auditBatch, processorTotal: processor, bankDeposit: bank,
      pmsVsBatch: pmsNet - batchTotal, batchVsProcessor: processor == null ? null : processor - batchTotal, processorVsBank: bank == null || processor == null ? null : bank - processor,
    };
  });
}
