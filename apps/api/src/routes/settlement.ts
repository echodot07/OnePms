/**
 * Settlement & batch center (CloudPay-style): dashboard, transaction and
 * batch search, batch detail, close batch, reconciliation with Shift4 and
 * the bank, and CSV/PDF exports.
 *
 * Until Shift4 is certified, batches are closed by the OnePMS simulator
 * and labelled Test mode. Which batch actions Shift4 allows through its
 * API is unknown until we have their approved interface, so the screen
 * shows a link to the processor's own portal (set in Settlement settings)
 * for anything OnePMS can't do.
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, checkLockout, clearFailures, recordFailure, requireAuth, verifyPassword } from "../auth.js";
import { requireSettlementUnlocked, settlementLockState } from "../domain/settlementLock.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { batchTotals, closeBatch, reconciliation, releaseBatch, unbatched } from "../domain/settlement.js";
import { interfaceConfig } from "../domain/interfaces.js";
import { reportCsv, type ReportOut, type Col } from "../domain/auditReports.js";
import { renderReportPdf } from "../pdf.js";
import { addDays } from "../domain/dates.js";

const IsoDate = z.iso.date();
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r.rows);
const n = (v: unknown) => Number(v ?? 0);

const TXN_FILTERS = z.object({
  view: z.enum(["all", "unsettled", "voids", "refunds", "open_auth", "captures", "releases"]).default("all"),
  from: IsoDate.optional(), to: IsoDate.optional(),
  bdFrom: IsoDate.optional(), bdTo: IsoDate.optional(),
  batchStatus: z.string().max(20).optional(), pmsBatch: z.coerce.number().int().optional(), processorBatch: z.string().max(60).optional(),
  txnId: z.string().max(80).optional(), authCode: z.string().max(20).optional(), guest: z.string().max(80).optional(), room: z.string().max(10).optional(),
  folio: z.string().max(30).optional(), last4: z.string().regex(/^\d{1,4}$/).optional(), terminal: z.string().max(60).optional(), employee: z.string().max(80).optional(),
  amountMin: z.coerce.number().min(0).optional(), amountMax: z.coerce.number().min(0).optional(),
  type: z.enum(["sale", "authorization", "capture", "refund", "void", "incremental_authorization"]).optional(),
  status: z.enum(["approved", "declined", "error", "unknown", "pending"]).optional(),
  batchId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
  format: z.enum(["json", "csv", "pdf"]).default("json"),
});
type TxnFilters = z.infer<typeof TXN_FILTERS>;

const TXN_COLS: Col[] = [
  { key: "time", label: "Time" }, { key: "businessDate", label: "Bus. date" }, { key: "type", label: "Type" }, { key: "status", label: "Status" },
  { key: "amount", label: "Amount", type: "money" }, { key: "card", label: "Card" }, { key: "authCode", label: "Auth" }, { key: "reference", label: "Processor ref" },
  { key: "guest", label: "Guest" }, { key: "room", label: "Room" }, { key: "folio", label: "Folio" }, { key: "terminal", label: "Terminal" },
  { key: "employee", label: "Employee" }, { key: "batch", label: "Batch" }, { key: "mode", label: "Mode" },
];

export const settlementRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const bdOf = async (pid: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, pid));
    return businessDate(ctx, pid, p!.tz);
  };
  const hotel = async (pid: string) => (await db.select({ name: s.properties.name }).from(s.properties).where(eq(s.properties.id, pid)))[0]!.name;

  // ---------------------------------------------------------------- Lock: password again to open Settlement
  const OPEN = new Set(["/api/settlement/lock", "/api/settlement/unlock"]);
  app.addHook("preHandler", async (req) => {
    if (OPEN.has(req.routeOptions.url ?? "")) return;
    const auth = requireAuth(req);
    if (!auth.permissions.has("settlement.view")) return; // the route's own permission check answers 403
    await requireSettlementUnlocked(db, auth);
  });

  app.get("/settlement/lock", { preHandler: can("settlement.view") }, async (req) => {
    const st = await settlementLockState(db, requireAuth(req));
    return { required: st.required, unlocked: st.unlocked, minutes: st.minutes };
  });

  app.post("/settlement/unlock", { preHandler: can("settlement.view") }, async (req) => {
    const auth = requireAuth(req);
    const { password } = z.object({ password: z.string().min(1, "enter your password").max(200) }).parse(req.body);
    const key = `settlement:${auth.user.id}`;
    checkLockout(key);
    if (!(await verifyPassword(password, auth.user.passwordHash))) {
      recordFailure(key);
      await db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "settlement.unlock_failed", subjectType: "settlement", subjectId: "lock", ipAddress: req.ip }));
      throw new HttpError(401, "That password isn't right.");
    }
    clearFailures(key);
    await db.update(s.sessions).set({ settlementUnlockedAt: new Date() }).where(eq(s.sessions.id, auth.sessionId));
    await db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "settlement.unlocked", subjectType: "settlement", subjectId: "lock", ipAddress: req.ip }));
    const st = await settlementLockState(db, auth);
    return { unlocked: true, minutes: st.minutes };
  });

  app.post("/settlement/lock", { preHandler: can("settlement.view") }, async (req) => {
    const auth = requireAuth(req);
    await db.update(s.sessions).set({ settlementUnlockedAt: null }).where(eq(s.sessions.id, auth.sessionId));
    return { unlocked: false };
  });

  /** What OnePMS can do with the current processor connection. */
  const capabilities = async (propertyId: string) => {
    const mode = await ctx.processor.modeFor(propertyId);
    const sim = mode === "simulate";
    return {
      mode,
      closeBatch: sim, batchStatusFromProcessor: sim, transactionLookup: sim,
      note: sim
        ? "Test mode: batches are closed and settled by the OnePMS simulator. No money moves."
        : "Batch actions depend on Shift4's approved interface. Use the processor portal for anything not available here.",
    };
  };

  async function searchTxns(pid: string, f: TxnFilters, bd: string) {
    const like = (v: string) => `%${v.replace(/[%_]/g, "")}%`;
    const conds = [sql`pt.property_id = ${pid}`, sql`pt.method = 'card'`];
    if (f.from) conds.push(sql`pt.created_at >= ${f.from}::date`);
    if (f.to) conds.push(sql`pt.created_at < (${f.to}::date + 1)`);
    if (f.bdFrom) conds.push(sql`pt.business_date >= ${f.bdFrom}`);
    if (f.bdTo) conds.push(sql`pt.business_date <= ${f.bdTo}`);
    if (f.batchStatus) conds.push(f.batchStatus === "none" ? sql`pt.settlement_batch_id is null` : sql`sb.status = ${f.batchStatus}`);
    if (f.pmsBatch != null) conds.push(sql`sb.pms_batch_number = ${f.pmsBatch}`);
    if (f.processorBatch) conds.push(sql`sb.processor_batch_id ilike ${like(f.processorBatch)}`);
    if (f.batchId) conds.push(sql`pt.settlement_batch_id = ${f.batchId}`);
    if (f.txnId) conds.push(sql`(pt.id::text ilike ${like(f.txnId)} or pt.processor_reference ilike ${like(f.txnId)})`);
    if (f.authCode) conds.push(sql`pt.auth_code ilike ${like(f.authCode)}`);
    if (f.last4) conds.push(sql`pt.card_last4 like ${"%" + f.last4}`);
    if (f.amountMin != null) conds.push(sql`pt.amount_cents >= ${Math.round(f.amountMin * 100)}`);
    if (f.amountMax != null) conds.push(sql`pt.amount_cents <= ${Math.round(f.amountMax * 100)}`);
    if (f.type) conds.push(sql`pt.type = ${f.type}`);
    if (f.status) conds.push(sql`pt.status = ${f.status}`);
    if (f.guest) conds.push(sql`(g.last_name || ', ' || g.first_name) ilike ${like(f.guest)}`);
    if (f.room) conds.push(sql`rm.number = ${f.room}`);
    if (f.folio) conds.push(sql`fo.folio_number ilike ${like(f.folio)}`);
    if (f.terminal) conds.push(sql`(d.name ilike ${like(f.terminal)} or pt.terminal_id ilike ${like(f.terminal)} or st.name ilike ${like(f.terminal)})`);
    if (f.employee) conds.push(sql`u.display_name ilike ${like(f.employee)}`);
    const v = f.view;
    if (v === "unsettled") conds.push(sql`pt.status = 'approved' and pt.type in ('sale','capture','refund','void') and pt.settlement_batch_id is null and not (pt.type = 'void' and par.type = 'authorization')`);
    if (v === "voids") conds.push(sql`pt.type = 'void' and par.type <> 'authorization'`);
    if (v === "releases") conds.push(sql`pt.type = 'void' and par.type = 'authorization'`);
    if (v === "refunds") conds.push(sql`pt.type = 'refund'`);
    if (v === "captures") conds.push(sql`pt.type in ('sale','capture') and pt.status = 'approved'`);
    if (v === "open_auth") conds.push(sql`pt.type = 'authorization' and pt.status = 'approved' and pt.amount_cents > coalesce((select sum(c.amount_cents) from payment_transactions c where c.parent_transaction_id = pt.id and c.type in ('capture','void') and c.status = 'approved'),0)`);
    const rows = rowsOf(await db.execute(sql`
      select pt.id, pt.created_at, pt.business_date::text as bd, pt.type, pt.status, pt.amount_cents, pt.card_brand, pt.card_last4, pt.auth_code,
        pt.processor_reference, pt.mode, pt.purpose, pt.reason, pt.terminal_id, pt.parent_transaction_id, par.type as parent_type,
        sb.id as batch_id, sb.pms_batch_number, sb.status as batch_status, sb.processor_batch_id,
        g.last_name || ', ' || g.first_name as guest, rm.number as room, fo.folio_number, fo.id as folio_id, r.id as reservation_id, r.confirmation_number,
        d.name as device, st.name as station, u.display_name as employee,
        (select coalesce(sum(c.amount_cents),0) from payment_transactions c where c.parent_transaction_id = pt.id and c.type in ('capture','void') and c.status = 'approved')::bigint as used
      from payment_transactions pt
      left join payment_transactions par on par.id = pt.parent_transaction_id
      left join settlement_batches sb on sb.id = pt.settlement_batch_id
      left join folios fo on fo.id = pt.folio_id
      left join reservations r on r.id = coalesce(fo.reservation_id, (select sd.reservation_id from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id where dt.payment_transaction_id = pt.id limit 1))
      left join guests g on g.id = r.primary_guest_id
      left join lateral (select rm0.number from reservation_rooms rr join rooms rm0 on rm0.id = rr.room_id where rr.reservation_id = r.id and rr.room_id is not null order by (rr.state = 'active') desc, rr.start_date desc limit 1) rm on true
      left join devices d on d.id = pt.device_id
      left join stations st on st.id = pt.station_id
      left join users u on u.id = pt.created_by
      where ${sql.join(conds, sql` and `)}
      order by pt.created_at desc limit ${f.limit}`));
    return rows.map((r: any) => ({
      id: r.id, time: new Date(r.created_at).toISOString(), businessDate: r.bd, type: r.parent_type === "authorization" && r.type === "void" ? "release" : r.type,
      rawType: r.type, status: r.status, amount: n(r.amount_cents), card: r.card_brand ? `${r.card_brand} ••${r.card_last4}` : "", authCode: r.auth_code,
      reference: r.processor_reference, mode: r.mode === "simulate" ? "Test" : r.mode, purpose: r.purpose, reason: r.reason,
      guest: r.guest, room: r.room, folio: r.folio_number, folioId: r.folio_id, cardBrand: r.card_brand, cardLast4: r.card_last4, reservationId: r.reservation_id, confirmation: r.confirmation_number,
      terminal: [r.device ?? r.terminal_id, r.station].filter(Boolean).join(" · "), employee: r.employee,
      batchId: r.batch_id, batch: r.pms_batch_number ? `#${r.pms_batch_number}` : "", batchStatus: r.batch_status, processorBatch: r.processor_batch_id,
      openAmount: r.type === "authorization" && r.status === "approved" ? n(r.amount_cents) - n(r.used) : null,
      ageDays: Math.max(0, (Date.parse(bd) - Date.parse(r.bd)) / 86_400_000),
    }));
  }

  async function send(reply: FastifyReply, pid: string, out: ReportOut, format: string, name: string) {
    if (format === "csv") {
      const [p] = await db.select({ name: s.properties.name, tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, pid));
      const [bd] = await db.select({ d: s.businessDates.currentDate }).from(s.businessDates).where(eq(s.businessDates.propertyId, pid));
      return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}.csv"`).send(reportCsv(out, { hotel: p!.name, businessDate: bd?.d ?? "", timezone: p!.tz }));
    }
    const pdf = await renderReportPdf(out, `${await hotel(pid)} - printed ${new Date().toLocaleString("en-US")}`);
    return reply.type("application/pdf").header("content-disposition", `attachment; filename="${name}.pdf"`).send(pdf);
  }

  // ---------------------------------------------------------------- Dashboard
  app.get("/settlement/summary", { preHandler: can("settlement.view") }, async (req) => {
    const auth = requireAuth(req);
    const pid = auth.propertyId;
    const bd = await bdOf(pid);
    const cfg = await interfaceConfig(db, pid, "settlement");
    const open = batchTotals(await unbatched(db, pid, bd));
    const [last] = await db.select().from(s.settlementBatches).where(eq(s.settlementBatches.propertyId, pid)).orderBy(desc(s.settlementBatches.pmsBatchNumber)).limit(1);
    const unsettled = await db.select().from(s.settlementBatches).where(and(eq(s.settlementBatches.propertyId, pid), sql`${s.settlementBatches.status} in ('open','submitted','mismatch','held')`));
    const [stuck] = rowsOf(await db.execute(sql`select count(*)::int as n from payment_transactions where property_id = ${pid} and status in ('pending','unknown')`));
    const [declines] = rowsOf(await db.execute(sql`select count(*)::int as n from payment_transactions where property_id = ${pid} and status = 'declined' and business_date = ${bd}`));
    const openAuth = await searchTxns(pid, { ...TXN_FILTERS.parse({}), view: "open_auth" }, bd);
    const recon = await reconciliation(db, pid, addDays(bd, -14), bd);
    const exceptions = [
      ...(n(stuck?.n) ? [{ severity: "stop", message: `${n(stuck?.n)} card transaction(s) have no answer from the processor. Resolve them before closing the day.` }] : []),
      ...unsettled.filter((b) => b.status === "held").map((b) => ({ severity: "stop", message: `Batch #${b.pmsBatchNumber} (${b.businessDate}) is held: its card transactions don't match the folios.` })),
      ...unsettled.filter((b) => b.status === "mismatch").map((b) => ({ severity: "stop", message: `Batch #${b.pmsBatchNumber} (${b.businessDate}) doesn't match the processor or bank.` })),
      ...openAuth.filter((a) => a.ageDays >= 7).map((a) => ({ severity: "check", message: `Card hold ${a.card} for ${a.guest ?? "?"} is ${a.ageDays} days old.` })),
      ...recon.filter((r) => r.closed && r.pmsVsBatch !== 0).map((r) => ({ severity: "check", message: `${r.businessDate}: card payments ($${(r.pmsNet / 100).toFixed(2)}) and batches ($${(r.batchTotal / 100).toFixed(2)}) differ.` })),
    ];
    return {
      businessDate: bd, capabilities: await capabilities(pid), portalUrl: cfg.settings.portalUrl || null, settings: cfg.settings,
      openBatch: open, lastBatch: last ?? null, unsettledBatches: unsettled.length, openAuthorizations: { count: openAuth.length, cents: openAuth.reduce((a, x) => a + (x.openAmount ?? 0), 0) },
      declinesToday: n(declines?.n), exceptions,
    };
  });

  // ---------------------------------------------------------------- Transactions
  app.get("/settlement/transactions", { preHandler: can("settlement.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const f = TXN_FILTERS.parse(req.query);
    const rows = await searchTxns(auth.propertyId, f, await bdOf(auth.propertyId));
    if (f.format === "json") return rows;
    const title = { all: "Card transactions", unsettled: "Unsettled transactions", voids: "Voided transactions", refunds: "Refunds", open_auth: "Open authorizations", captures: "Card captures", releases: "Authorization releases" }[f.view];
    const approved = rows.filter((r) => r.status === "approved");
    return send(reply, auth.propertyId, {
      id: "settlement-transactions", title, subtitle: `${rows.length} transaction(s)${f.bdFrom || f.bdTo ? ` · business dates ${f.bdFrom ?? "…"} to ${f.bdTo ?? "…"}` : ""}`,
      sections: [{ columns: TXN_COLS, rows, totals: { time: "Approved total", amount: approved.reduce((a, r) => a + r.amount * (["refund", "void"].includes(r.rawType) ? -1 : r.rawType === "authorization" ? 0 : 1), 0) }, empty: "No transactions match." }],
    }, f.format, `settlement-${f.view}`);
  });

  // ---------------------------------------------------------------- Batches
  app.get("/settlement/batches", { preHandler: can("settlement.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const q = z.object({
      from: IsoDate.optional(), to: IsoDate.optional(), status: z.string().max(20).optional(), pmsBatch: z.coerce.number().int().optional(),
      processorBatch: z.string().max(60).optional(), format: z.enum(["json", "csv", "pdf"]).default("json"),
    }).parse(req.query);
    const rows = await db.select({ b: s.settlementBatches, by: s.users.displayName }).from(s.settlementBatches).leftJoin(s.users, eq(s.users.id, s.settlementBatches.closedBy))
      .where(and(
        eq(s.settlementBatches.propertyId, auth.propertyId),
        q.from ? sql`${s.settlementBatches.businessDate} >= ${q.from}` : undefined, q.to ? sql`${s.settlementBatches.businessDate} <= ${q.to}` : undefined,
        q.status === "unsettled" ? sql`${s.settlementBatches.status} in ('open','submitted','mismatch','held')` : q.status ? eq(s.settlementBatches.status, q.status) : undefined,
        q.pmsBatch != null ? eq(s.settlementBatches.pmsBatchNumber, q.pmsBatch) : undefined,
        q.processorBatch ? sql`${s.settlementBatches.processorBatchId} ilike ${"%" + q.processorBatch + "%"}` : undefined,
      )).orderBy(desc(s.settlementBatches.pmsBatchNumber)).limit(1000);
    const list = rows.map(({ b, by }) => ({
      ...b, closedByName: by, net: b.expectedTotalCents,
      processorDifference: b.processorTotalCents == null ? null : b.processorTotalCents - b.expectedTotalCents,
      bankDifference: b.bankDepositCents == null || b.processorTotalCents == null ? null : b.bankDepositCents - b.processorTotalCents,
    }));
    if (q.format === "json") return list;
    return send(reply, auth.propertyId, {
      id: "settlement-batches", title: "Settlement batches", subtitle: `${list.length} batch(es)`,
      sections: [{
        columns: [{ key: "number", label: "PMS #" }, { key: "businessDate", label: "Bus. date" }, { key: "status", label: "Status" }, { key: "processorBatchId", label: "Processor batch" },
          { key: "count", label: "Txns", type: "int" }, { key: "gross", label: "Sales", type: "money" }, { key: "refunds", label: "Refunds", type: "money" }, { key: "voids", label: "Voids", type: "money" },
          { key: "net", label: "Net", type: "money" }, { key: "processor", label: "Processor", type: "money" }, { key: "bank", label: "Bank deposit", type: "money" }, { key: "closedBy", label: "Closed by" }],
        rows: list.map((b) => ({ number: b.pmsBatchNumber, businessDate: b.businessDate, status: b.mode === "simulate" ? `${b.status} (test)` : b.status, processorBatchId: b.processorBatchId, count: b.transactionCount, gross: b.grossSalesCents, refunds: b.refundsCents, voids: b.voidsCents, net: b.net, processor: b.processorTotalCents, bank: b.bankDepositCents, closedBy: b.closedByName ?? "Night audit" })),
        totals: { number: "Total", net: list.reduce((a, b) => a + b.net, 0) },
      }],
    }, q.format, "settlement-batches");
  });

  app.get("/settlement/batches/:id", { preHandler: can("settlement.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { format } = z.object({ format: z.enum(["json", "csv", "pdf"]).default("json") }).parse(req.query);
    const [row] = await db.select({ b: s.settlementBatches, by: s.users.displayName }).from(s.settlementBatches).leftJoin(s.users, eq(s.users.id, s.settlementBatches.closedBy))
      .where(and(eq(s.settlementBatches.id, id), eq(s.settlementBatches.propertyId, auth.propertyId)));
    if (!row) throw new HttpError(404, "Batch not found");
    const b = row.b;
    const txns = await searchTxns(auth.propertyId, { ...TXN_FILTERS.parse({}), batchId: id, limit: 5000 }, await bdOf(auth.propertyId));
    const recs = await db.select({ r: s.settlementReconciliations, by: s.users.displayName }).from(s.settlementReconciliations).leftJoin(s.users, eq(s.users.id, s.settlementReconciliations.createdBy))
      .where(eq(s.settlementReconciliations.batchId, id)).orderBy(desc(s.settlementReconciliations.createdAt));
    const recount = batchTotals(txns.map((t) => ({ type: t.rawType, amountCents: t.amount })));
    const mc = b.matchCheck as { ok: boolean; settledAnyway?: boolean; differenceCents: number; problems: { card: string; type: string; amountCents: number; reason: string }[] } | null;
    const exceptions = [
      ...(mc && !mc.ok ? [`${mc.settledAnyway ? "Settled anyway: " : "Held: "}${mc.problems.length} card transaction(s) don't match the folios/deposits (difference $${(mc.differenceCents / 100).toFixed(2)}).`,
        ...mc.problems.map((p) => `${p.card} ${p.type} $${(p.amountCents / 100).toFixed(2)}: ${p.reason}.`)] : []),
      ...(recount.net !== b.expectedTotalCents ? [`Transactions in this batch add up to $${(recount.net / 100).toFixed(2)}, but the batch says $${(b.expectedTotalCents / 100).toFixed(2)}.`] : []),
      ...(b.processorTotalCents != null && b.processorTotalCents !== b.expectedTotalCents ? [`Processor total differs by $${((b.processorTotalCents - b.expectedTotalCents) / 100).toFixed(2)}.`] : []),
      ...(b.bankDepositCents != null && b.processorTotalCents != null && b.bankDepositCents !== b.processorTotalCents ? [`Bank deposit differs from the processor by $${((b.bankDepositCents - b.processorTotalCents) / 100).toFixed(2)} (fees are often taken here).`] : []),
    ];
    const detail = { ...b, closedByName: row.by, transactions: txns, reconciliations: recs.map((r) => ({ ...r.r, by: r.by })), exceptions, recount };
    if (format === "json") return detail;
    return send(reply, auth.propertyId, {
      id: "settlement-batch", title: `Batch #${b.pmsBatchNumber} · ${b.businessDate}`,
      subtitle: `${b.mode === "simulate" ? "TEST MODE · " : ""}Status ${b.status} · Processor batch ${b.processorBatchId ?? "—"} · Closed ${b.closedAt ? new Date(b.closedAt).toLocaleString("en-US") : "—"}${b.settledAt ? ` · Settled ${new Date(b.settledAt).toLocaleString("en-US")}` : ""}`,
      notes: exceptions,
      sections: [
        { title: "Totals", columns: [{ key: "k", label: "" }, { key: "v", label: "Amount", type: "money" }], rows: [
          { k: "Sales and captures", v: b.grossSalesCents }, { k: "Refunds", v: -(b.refundsCents ?? 0) }, { k: "Voids", v: -(b.voidsCents ?? 0) }, { k: "Net (OnePMS)", v: b.expectedTotalCents },
          { k: "Processor total", v: b.processorTotalCents }, { k: "Bank deposit", v: b.bankDepositCents }] },
        { title: "Transactions", columns: TXN_COLS, rows: txns },
      ],
    }, format, `batch-${b.pmsBatchNumber}`);
  });

  /** Close the current batch now (only when the processor connection supports it). */
  app.post("/settlement/batches/close", { preHandler: can("settlement.batch") }, async (req) => {
    const auth = requireAuth(req);
    const cap = await capabilities(auth.propertyId);
    if (!cap.closeBatch) {
      const cfg = await interfaceConfig(db, auth.propertyId, "settlement");
      throw new HttpError(409, `Closing a batch from OnePMS isn't available with the current Shift4 connection.${cfg.settings.portalUrl ? ` Close it in the processor portal: ${cfg.settings.portalUrl}` : " Close it in Shift4's portal, then record the totals here."}`);
    }
    const bd = await bdOf(auth.propertyId);
    return db.transaction(async (tx) => {
      const batch = await closeBatch(tx, auth.propertyId, bd, auth.user.id);
      if (!batch) throw new HttpError(409, "There are no card transactions waiting to be batched.");
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "settlement.batch_closed", subjectType: "settlement_batch", subjectId: batch.id, after: { number: batch.pmsBatchNumber, net: batch.expectedTotalCents, count: batch.transactionCount, mode: batch.mode }, ipAddress: req.ip });
      return batch;
    });
  });

  /** A held batch: check the numbers again, or (with a reason) settle it anyway. */
  app.post("/settlement/batches/:id/release", { preHandler: can("settlement.batch") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({ force: z.boolean().default(false), reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    if (b.force && (!b.reason || b.reason.length < 5)) throw new HttpError(400, "Say why the batch is settled even though the numbers don't match");
    return db.transaction(async (tx) => {
      const [batch] = await tx.select().from(s.settlementBatches).where(and(eq(s.settlementBatches.id, id), eq(s.settlementBatches.propertyId, auth.propertyId))).for("update");
      if (!batch) throw new HttpError(404, "Batch not found");
      if (batch.status !== "held") throw new HttpError(409, "Only a held batch (numbers don't match) can be released");
      const r = await releaseBatch(tx, batch, { force: b.force });
      if (r.released) {
        await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: b.force && !r.check.ok ? "settlement.batch_settled_anyway" : "settlement.batch_released", subjectType: "settlement_batch", subjectId: id,
          after: { number: batch.pmsBatchNumber, matched: r.check.ok, problems: r.check.problems.length, differenceCents: r.check.differenceCents, reason: b.reason ?? null }, ipAddress: req.ip });
      }
      return { released: r.released, check: r.check };
    });
  });

  /** Record what the processor and/or bank reported. Differences are shown, never "fixed". */
  app.post("/settlement/batches/:id/reconcile", { preHandler: can("settlement.reconcile") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({
      processorTotalCents: z.number().int().min(-100_000_000).max(100_000_000).nullable().optional(),
      bankDepositCents: z.number().int().min(-100_000_000).max(100_000_000).nullable().optional(),
      bankDepositDate: IsoDate.nullable().optional(),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body);
    if (b.processorTotalCents == null && b.bankDepositCents == null) throw new HttpError(400, "Enter the processor total, the bank deposit, or both.");
    return db.transaction(async (tx) => {
      const [batch] = await tx.select().from(s.settlementBatches).where(and(eq(s.settlementBatches.id, id), eq(s.settlementBatches.propertyId, auth.propertyId)));
      if (!batch) throw new HttpError(404, "Batch not found");
      const cfg = await interfaceConfig(tx, auth.propertyId, "settlement");
      const processor = b.processorTotalCents ?? batch.processorTotalCents;
      const bank = b.bankDepositCents ?? batch.bankDepositCents;
      const pDiff = processor == null ? null : processor - batch.expectedTotalCents;
      const bDiff = bank == null || processor == null ? null : bank - processor;
      const ok = (d: number | null) => d == null || Math.abs(d) <= cfg.settings.toleranceCents;
      // A held batch stays held until its card transactions match the folios (Check again / Settle anyway).
      const status = batch.status === "held" ? "held" : !ok(pDiff) ? "mismatch" : processor != null ? "settled" : batch.status;
      await tx.insert(s.settlementReconciliations).values({
        propertyId: auth.propertyId, batchId: id, pmsTotalCents: batch.expectedTotalCents, processorTotalCents: processor, bankDepositCents: bank,
        bankDepositDate: b.bankDepositDate ?? batch.bankDepositDate, processorDifferenceCents: pDiff, bankDifferenceCents: bDiff, note: b.note || null, createdBy: auth.user.id,
      });
      const [row] = await tx.update(s.settlementBatches).set({
        processorTotalCents: processor, bankDepositCents: bank, bankDepositDate: b.bankDepositDate ?? batch.bankDepositDate, status,
        reconciledBy: auth.user.id, reconciledAt: new Date(), settledAt: batch.settledAt ?? (status === "settled" ? new Date() : null),
      }).where(eq(s.settlementBatches.id, id)).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "settlement.reconciled", subjectType: "settlement_batch", subjectId: id,
        before: { processorTotalCents: batch.processorTotalCents, bankDepositCents: batch.bankDepositCents, status: batch.status },
        after: { processorTotalCents: processor, bankDepositCents: bank, status, processorDifferenceCents: pDiff, bankDifferenceCents: bDiff, note: b.note ?? null }, ipAddress: req.ip });
      return { ...row!, processorDifference: pDiff, bankDifference: bDiff, withinTolerance: ok(pDiff) };
    });
  });

  // ---------------------------------------------------------------- Reconciliation by day
  app.get("/settlement/reconciliation", { preHandler: can("settlement.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    const q = z.object({ from: IsoDate.default(addDays(bd, -30)), to: IsoDate.default(bd), format: z.enum(["json", "csv", "pdf"]).default("json") }).parse(req.query);
    if (q.to < q.from) throw new HttpError(400, "'To' is before 'From'");
    const rows = await reconciliation(db, auth.propertyId, q.from, q.to);
    if (q.format === "json") return rows;
    return send(reply, auth.propertyId, {
      id: "settlement-reconciliation", title: "Card reconciliation", subtitle: `${q.from} to ${q.to} · OnePMS vs night audit vs processor vs bank`,
      sections: [{
        columns: [{ key: "businessDate", label: "Bus. date" }, { key: "pmsNet", label: "PMS card net", type: "money" }, { key: "folioCardPayments", label: "Folio card pmts", type: "money" },
          { key: "batchTotal", label: "Batches", type: "money" }, { key: "nightAuditBatch", label: "Night audit batch", type: "money" }, { key: "processorTotal", label: "Processor", type: "money" },
          { key: "bankDeposit", label: "Bank", type: "money" }, { key: "pmsVsBatch", label: "PMS - batch", type: "money" }, { key: "batchVsProcessor", label: "Processor - batch", type: "money" }, { key: "processorVsBank", label: "Bank - processor", type: "money" }],
        rows: rows.map((r) => ({ ...r })),
        note: "PMS card net counts card sales, captures and deposits taken by card, less refunds and voids. Folio card payments leave out deposits held by card.",
      }],
    }, q.format, `card-reconciliation-${q.from}-to-${q.to}`);
  });
};
