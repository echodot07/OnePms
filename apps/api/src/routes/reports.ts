/**
 * Reports. Money comes from the posted ledger (folio entries, tax
 * transactions, payment transactions), so reports always match the folios.
 * Add ?format=csv to any report to download it.
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { businessDate } from "./auth.js";
import { addDays, nightsBetween } from "../domain/dates.js";
import { AUDIT_REPORTS, listCsv, reportCsv, reportHtml, runAuditReport, type CsvMeta, type ReportOut } from "../domain/auditReports.js";
import { archiveAuditReports, archiveIndex, archivedReport } from "../domain/reportArchive.js";
import { renderReportPdf } from "../pdf.js";
import { writeAudit } from "../audit.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Format = z.enum(["json", "csv"]).default("json");
const n = (v: unknown) => Number(v ?? 0);
/** Plain names for non-card payment methods. */
const BRAND_LABEL: Record<string, string> = { VISA: "Visa", MC: "Mastercard", MASTERCARD: "Mastercard", AMEX: "American Express", DISC: "Discover", DISCOVER: "Discover", JCB: "JCB", DINERS: "Diners Club" };
const PAY_LABEL: Record<string, string> = { cash: "Cash", check: "Check", direct_bill: "Direct bill", bank_transfer: "Bank transfer", other: "Other", gift_card: "Gift card", city_ledger: "City ledger" };
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 10000) / 100 : 0);
/** "$1,253.22" and "($20.00)", like the classic PMS exports. */
const money = (c: number) => { const t = `$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; return c < 0 ? `(${t})` : t; };

type Row = Record<string, string | number | null>;
/** Download a list as CSV in the classic layout (hotel, business date and printed date on every row). */
function sendCsv(reply: FastifyReply, meta: CsvMeta & { title: string; subtitle: string }, name: string, rows: Row[], columns: [key: string, label: string][]) {
  reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}.csv"`);
  return reply.send(listCsv(meta.title, meta.subtitle, rows, columns, meta));
}

async function roomsAvailable(db: Db, propertyId: string, date: string) {
  const [r] = await db.select({
    total: sql<number>`count(*)::int`,
    ooo: sql<number>`count(*) filter (where exists (select 1 from room_blocks b where b.room_id = ${s.rooms.id} and b.start_date <= ${date} and b.end_date > ${date}))::int`,
  }).from(s.rooms).where(and(eq(s.rooms.propertyId, propertyId), eq(s.rooms.isActive, true)));
  return { total: r?.total ?? 0, outOfOrder: r?.ooo ?? 0, available: (r?.total ?? 0) - (r?.ooo ?? 0) };
}

/** Rooms sold and room revenue per stay date, from posted room charges (net of reversals). */
async function roomNights(db: Db, propertyId: string, from: string, to: string) {
  const rows = await db.execute(sql`
    select e.stay_date::text as d,
      count(*) filter (where e.kind = 'room' and not exists (select 1 from folio_entries r where r.reverses_entry_id = e.id and r.kind = 'reversal'))::int as sold,
      coalesce(sum(e.amount_cents) filter (where e.transaction_code = 'RM'), 0)::bigint as revenue
    from folio_entries e
    where e.property_id = ${propertyId} and e.transaction_code = 'RM' and e.stay_date >= ${from} and e.stay_date <= ${to}
    group by e.stay_date`);
  return new Map(rowsOf(rows).map((r: any) => [r.d as string, { sold: n(r.sold), revenue: n(r.revenue) }]));
}

/** postgres-js returns an array, PGlite returns { rows }. */
function rowsOf(res: any): any[] { return Array.isArray(res) ? res : res.rows; }

export const reportRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const bdOf = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };
  /** Hotel name, business date and time zone for exported rows. */
  const csvMeta = async (propertyId: string, date: string, title: string, subtitle: string) => {
    const [p] = await db.select({ name: s.properties.name, tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return { hotel: p!.name, businessDate: date, timezone: p!.tz, title, subtitle };
  };
  const range = (q: unknown) => {
    const r = z.object({ from: IsoDate, to: IsoDate, format: Format }).parse(q);
    if (r.to < r.from) throw new HttpError(400, "'To' is before 'From'");
    if (nightsBetween(r.from, r.to).length > 366) throw new HttpError(400, "Pick up to 4 quarters (one year) at a time");
    return r;
  };

  // ---------------------------------------------------------------- Manager's report (one day)
  app.get("/reports/manager", { preHandler: can("report.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth.propertyId);
    const q = z.object({ date: IsoDate.optional(), format: Format }).parse(req.query);
    const date = q.date ?? bd;
    const pid = auth.propertyId;
    const closed = date < bd;
    const monthStart = date.slice(0, 8) + "01";

    const inv = await roomsAvailable(db, pid, date);
    const nightsMap = await roomNights(db, pid, monthStart, date);
    let today = nightsMap.get(date) ?? { sold: 0, revenue: 0 };
    if (!closed) {
      // Day still open: tonight's room charges post at Close day, so show what's expected.
      const [x] = rowsOf(await db.execute(sql`
        select count(*)::int as sold, coalesce(sum(nr.amount_cents),0)::bigint as revenue
        from reservations r join reservation_rooms rr on rr.reservation_id = r.id and rr.state <> 'cancelled' and not r.is_test
        join reservation_nightly_rates nr on nr.reservation_room_id = rr.id and nr.stay_date = ${date}
        where r.property_id = ${pid} and r.status = 'checked_in'`));
      today = { sold: n(x?.sold), revenue: n(x?.revenue) };
    }

    const byCode = rowsOf(await db.execute(sql`
      select e.transaction_code as code, tc.name, tc.category, sum(e.amount_cents)::bigint as cents
      from folio_entries e left join transaction_codes tc on tc.property_id = e.property_id and tc.code = e.transaction_code
      where e.property_id = ${pid} and e.business_date = ${date}
      group by e.transaction_code, tc.name, tc.category order by tc.category, e.transaction_code`)).map((r: any) => ({ code: r.code, name: r.name ?? r.code, category: r.category ?? "other", cents: n(r.cents) }));

    const payments = rowsOf(await db.execute(sql`
      select p.method, coalesce(p.card_brand, '') as brand,
        sum(case when p.type in ('refund','void') then -p.amount_cents else p.amount_cents end)::bigint as cents, count(*)::int as count
      from payment_transactions p
      where p.property_id = ${pid} and p.business_date = ${date} and p.status = 'approved' and p.type <> 'authorization'
        and not (p.purpose = 'deposit' and p.type = 'void')
      group by p.method, p.card_brand order by p.method`)).map((r: any) => ({ method: r.method, brand: r.brand, cents: n(r.cents), count: n(r.count) }));

    const [moves] = rowsOf(await db.execute(sql`
      select
        count(*) filter (where arrival_date = ${date} and status in ('checked_in','checked_out'))::int as arrivals,
        count(*) filter (where departure_date = ${date} and status = 'checked_out')::int as departures,
        count(*) filter (where arrival_date = ${date} and status = 'no_show')::int as no_shows,
        count(*) filter (where cancelled_at::date = ${date}::date)::int as cancellations,
        count(*) filter (where created_at::date = ${date}::date)::int as bookings_made
      from reservations where property_id = ${pid} and not is_test`));

    const [ledger] = rowsOf(await db.execute(sql`
      select coalesce(sum(e.amount_cents),0)::bigint as open_balance
      from folio_entries e join folios f on f.id = e.folio_id where f.property_id = ${pid} and f.status = 'open'`));
    const [deps] = rowsOf(await db.execute(sql`
      select coalesce(sum(dt.amount_cents),0)::bigint as held,
        coalesce(sum(dt.amount_cents) filter (where p.type = 'authorization'),0)::bigint as held_as_hold
      from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id
      left join payment_transactions p on p.id = (select dt2.payment_transaction_id from deposit_transactions dt2 where dt2.security_deposit_id = sd.id and dt2.kind = 'hold' limit 1)
      where sd.property_id = ${pid}`));

    // Month to date (closed days only, plus today's figure).
    let mtdSold = 0, mtdRevenue = 0, mtdAvailable = 0;
    for (const d of nightsBetween(monthStart, date).concat(date)) {
      const x = d === date ? today : nightsMap.get(d) ?? { sold: 0, revenue: 0 };
      mtdSold += x.sold; mtdRevenue += x.revenue;
      mtdAvailable += d === date ? inv.available : (await roomsAvailable(db, pid, d)).available;
    }

    const taxCents = byCode.filter((c) => c.category === "tax").reduce((a, c) => a + c.cents, 0);
    const feeCents = byCode.filter((c) => c.category === "fee").reduce((a, c) => a + c.cents, 0);
    const result = {
      date, businessDate: bd, dayClosed: closed,
      rooms: { ...inv, occupied: today.sold, vacant: Math.max(0, inv.available - today.sold) },
      today: {
        roomRevenueCents: today.revenue, occupancyPercent: pct(today.sold, inv.available),
        adrCents: today.sold ? Math.round(today.revenue / today.sold) : 0, revparCents: inv.available ? Math.round(today.revenue / inv.available) : 0,
        taxCents, feeCents,
      },
      monthToDate: {
        from: monthStart, roomNightsSold: mtdSold, roomRevenueCents: mtdRevenue, occupancyPercent: pct(mtdSold, mtdAvailable),
        adrCents: mtdSold ? Math.round(mtdRevenue / mtdSold) : 0, revparCents: mtdAvailable ? Math.round(mtdRevenue / mtdAvailable) : 0,
      },
      postingsByCode: byCode, payments, paymentsTotalCents: payments.reduce((a, p) => a + p.cents, 0),
      movement: { arrivals: n(moves?.arrivals), departures: n(moves?.departures), noShows: n(moves?.no_shows), cancellations: n(moves?.cancellations), bookingsMade: n(moves?.bookings_made) },
      guestLedgerCents: n(ledger?.open_balance), depositsHeldCents: n(deps?.held), depositsOnHoldCents: n(deps?.held_as_hold),
    };

    if (q.format === "csv") {
      const t = result.today, m = result.monthToDate;
      const rows: Row[] = [
        { k: "Date", today: date, mtd: `${monthStart} to ${date}` },
        { k: "Day closed", today: closed ? "yes" : "no (tonight's rooms are expected, not yet posted)", mtd: "" },
        { k: "Rooms available", today: inv.available, mtd: mtdAvailable },
        { k: "Rooms out of order", today: inv.outOfOrder, mtd: "" },
        { k: "Rooms occupied", today: today.sold, mtd: mtdSold },
        { k: "Occupancy %", today: t.occupancyPercent, mtd: m.occupancyPercent },
        { k: "Room revenue", today: money(t.roomRevenueCents), mtd: money(m.roomRevenueCents) },
        { k: "ADR", today: money(t.adrCents), mtd: money(m.adrCents) },
        { k: "RevPAR", today: money(t.revparCents), mtd: money(m.revparCents) },
        { k: "Tax posted", today: money(taxCents), mtd: "" },
        { k: "Fees posted", today: money(feeCents), mtd: "" },
        { k: "Payments (net)", today: money(result.paymentsTotalCents), mtd: "" },
        { k: "Arrivals", today: result.movement.arrivals, mtd: "" },
        { k: "Departures", today: result.movement.departures, mtd: "" },
        { k: "No-shows", today: result.movement.noShows, mtd: "" },
        { k: "Cancellations", today: result.movement.cancellations, mtd: "" },
        { k: "Guest ledger (open folios)", today: money(result.guestLedgerCents), mtd: "" },
        { k: "Deposits held", today: money(result.depositsHeldCents), mtd: "" },
        ...byCode.map((c) => ({ k: `Posted: ${c.code} ${c.name}`, today: money(c.cents), mtd: "" })),
        ...payments.map((p) => ({ k: `Payments: ${p.method}${p.brand ? " " + p.brand : ""}`, today: money(p.cents), mtd: "" })),
      ];
      return sendCsv(reply, await csvMeta(auth.propertyId, date, "Manager Report", date), `manager-report-${date}`, rows, [["k", "Item"], ["today", "Day"], ["mtd", "Month to date"]]);
    }
    return result;
  });

  // ---------------------------------------------------------------- Revenue by day
  app.get("/reports/revenue", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const q = range(req.query);
    const pid = auth.propertyId;
    const nights = await roomNights(db, pid, q.from, q.to);
    const posted = rowsOf(await db.execute(sql`
      select e.business_date::text as d,
        coalesce(sum(e.amount_cents) filter (where tc.category = 'tax'),0)::bigint as tax,
        coalesce(sum(e.amount_cents) filter (where tc.category = 'fee'),0)::bigint as fees,
        coalesce(-sum(e.amount_cents) filter (where tc.category = 'payment' or e.transaction_code = 'DEP-APPLY'),0)::bigint as paid
      from folio_entries e left join transaction_codes tc on tc.property_id = e.property_id and tc.code = e.transaction_code
      where e.property_id = ${pid} and e.business_date between ${q.from} and ${q.to} group by e.business_date`));
    const byDate = new Map(posted.map((r: any) => [r.d, r]));
    const rows = [];
    for (const d of nightsBetween(q.from, q.to).concat(q.to)) {
      const inv = await roomsAvailable(db, pid, d);
      const x = nights.get(d) ?? { sold: 0, revenue: 0 };
      const p: any = byDate.get(d) ?? {};
      rows.push({
        date: d, roomsAvailable: inv.available, roomsSold: x.sold, occupancyPercent: pct(x.sold, inv.available),
        roomRevenueCents: x.revenue, adrCents: x.sold ? Math.round(x.revenue / x.sold) : 0, revparCents: inv.available ? Math.round(x.revenue / inv.available) : 0,
        taxCents: n(p.tax), feeCents: n(p.fees), paymentsCents: n(p.paid),
      });
    }
    const tot = rows.reduce((a, r) => ({ sold: a.sold + r.roomsSold, avail: a.avail + r.roomsAvailable, rev: a.rev + r.roomRevenueCents, tax: a.tax + r.taxCents, fees: a.fees + r.feeCents, paid: a.paid + r.paymentsCents }), { sold: 0, avail: 0, rev: 0, tax: 0, fees: 0, paid: 0 });
    const totals = {
      roomsSold: tot.sold, roomsAvailable: tot.avail, occupancyPercent: pct(tot.sold, tot.avail), roomRevenueCents: tot.rev,
      adrCents: tot.sold ? Math.round(tot.rev / tot.sold) : 0, revparCents: tot.avail ? Math.round(tot.rev / tot.avail) : 0, taxCents: tot.tax, feeCents: tot.fees, paymentsCents: tot.paid,
    };
    if (q.format === "csv") {
      const out = [...rows, { date: "TOTAL", ...totals }].map((r) => ({
        date: r.date, avail: r.roomsAvailable, sold: r.roomsSold, occ: r.occupancyPercent, rev: money(r.roomRevenueCents), adr: money(r.adrCents),
        revpar: money(r.revparCents), tax: money(r.taxCents), fees: money(r.feeCents), paid: money(r.paymentsCents),
      }));
      return sendCsv(reply, await csvMeta(auth.propertyId, q.to, "Revenue Report", `${q.from} to ${q.to}`), `revenue-${q.from}-to-${q.to}`, out, [["date", "Date"], ["avail", "Rooms available"], ["sold", "Rooms sold"], ["occ", "Occupancy %"], ["rev", "Room revenue"], ["adr", "ADR"], ["revpar", "RevPAR"], ["tax", "Tax"], ["fees", "Fees"], ["paid", "Payments"]]);
    }
    return { from: q.from, to: q.to, rows, totals };
  });

  // ---------------------------------------------------------------- Tax report
  app.get("/reports/tax", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const q = range(req.query);
    const rows = rowsOf(await db.execute(sql`
      select r.code, max(r.name) as name,
        coalesce(sum(t.taxable_amount_cents) filter (where not t.is_exempt),0)::bigint as taxable,
        coalesce(sum(t.tax_amount_cents),0)::bigint as tax,
        coalesce(sum(t.taxable_amount_cents) filter (where t.is_exempt),0)::bigint as exempt_revenue,
        count(*) filter (where t.is_exempt)::int as exempt_nights
      from tax_transactions t join tax_rules r on r.id = t.tax_rule_id
      where t.property_id = ${auth.propertyId} and t.business_date between ${q.from} and ${q.to}
      group by r.code order by r.code`)).map((r: any) => ({
        code: r.code, name: r.name, taxableCents: n(r.taxable), taxCents: n(r.tax), exemptRevenueCents: n(r.exempt_revenue), exemptNights: n(r.exempt_nights),
      }));
    const totalTax = rows.reduce((a, r) => a + r.taxCents, 0);
    if (q.format === "csv") {
      const out = rows.map((r) => ({ code: r.code, name: r.name, taxable: money(r.taxableCents), tax: money(r.taxCents), exempt: money(r.exemptRevenueCents), nights: r.exemptNights }));
      out.push({ code: "TOTAL", name: "", taxable: "", tax: money(totalTax), exempt: "", nights: "" as any });
      return sendCsv(reply, await csvMeta(auth.propertyId, q.to, "Tax Report", `${q.from} to ${q.to}`), `tax-${q.from}-to-${q.to}`, out, [["code", "Tax code"], ["name", "Tax"], ["taxable", "Taxable room revenue"], ["tax", "Tax collected"], ["exempt", "Long-stay exempt revenue"], ["nights", "Exempt nights"]]);
    }
    return { from: q.from, to: q.to, rows, totalTaxCents: totalTax };
  });

  // ---------------------------------------------------------------- Payments
  app.get("/reports/payments", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const q = range(req.query);
    const rows = rowsOf(await db.execute(sql`
      select p.business_date::text as date, p.created_at, p.type, p.method, p.purpose, p.card_brand, p.card_last4, p.amount_cents, p.status, p.auth_code,
        p.processor_reference, p.reason, u.display_name as clerk, r.confirmation_number as conf,
        (select g.first_name || ' ' || g.last_name from guests g where g.id = r.primary_guest_id) as guest,
        f.folio_number, r.id as reservation_id,
        (select rm.number from reservation_rooms rr join rooms rm on rm.id = rr.room_id where rr.reservation_id = r.id order by (rr.state = 'active') desc limit 1) as room
      from payment_transactions p
      left join users u on u.id = p.created_by
      left join folios f on f.id = p.folio_id
      left join reservations r on r.id = coalesce(f.reservation_id, (select sd.reservation_id from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id where dt.payment_transaction_id = p.id limit 1))
      where p.property_id = ${auth.propertyId} and p.business_date between ${q.from} and ${q.to}
      order by p.created_at`)).map((r: any) => ({
        date: r.date, time: new Date(r.created_at).toISOString(), type: r.type, method: r.method, purpose: r.purpose, card: r.card_brand ? `${r.card_brand} ${r.card_last4}` : "",
        amountCents: n(r.amount_cents), signedCents: r.status !== "approved" || r.type === "authorization" || (r.purpose === "deposit" && r.type === "void") ? 0 : (r.type === "refund" || r.type === "void" ? -n(r.amount_cents) : n(r.amount_cents)),
        status: r.status, authCode: r.auth_code, reference: r.processor_reference, reason: r.reason, clerk: r.clerk, confirmation: r.conf, guest: r.guest,
        folio: r.folio_number ?? null, reservationId: r.reservation_id ?? null, room: r.room ?? null,
        payType: r.method === "card" ? (BRAND_LABEL[String(r.card_brand).toUpperCase()] ?? (r.card_brand || "Card")) : PAY_LABEL[r.method as string] ?? String(r.method),
      }));
    const counted = rows.filter((r) => r.signedCents !== 0);
    // Money collected per payment type: how many, taken in, refunded, net.
    const byType = new Map<string, { method: string; count: number; collectedCents: number; refundedCents: number; cents: number }>();
    for (const r of counted) {
      const t = byType.get(r.payType) ?? { method: r.payType, count: 0, collectedCents: 0, refundedCents: 0, cents: 0 };
      t.count++; t.cents += r.signedCents;
      if (r.signedCents > 0) t.collectedCents += r.signedCents; else t.refundedCents -= r.signedCents;
      byType.set(r.payType, t);
    }
    const summary = [...byType.values()].sort((a, b) => b.cents - a.cents);
    // And per guest folio: what each folio paid, with which types.
    const byFolioMap = new Map<string, { folio: string | null; reservationId: string | null; guest: string | null; room: string | null; confirmation: string | null; count: number; cents: number; types: Record<string, number> }>();
    for (const r of counted) {
      const key = r.folio ?? r.reservationId ?? "none";
      const f = byFolioMap.get(key) ?? { folio: r.folio, reservationId: r.reservationId, guest: r.guest, room: r.room, confirmation: r.confirmation, count: 0, cents: 0, types: {} as Record<string, number> };
      const t = String(r.payType);
      f.count++; f.cents += r.signedCents; f.types[t] = (f.types[t] ?? 0) + r.signedCents;
      byFolioMap.set(key, f);
    }
    const byFolio = [...byFolioMap.values()].sort((a, b) => b.cents - a.cents);
    const { view } = z.object({ view: z.enum(["all", "types", "folios"]).default("all") }).parse(req.query);
    if (q.format === "csv") {
      const meta = await csvMeta(auth.propertyId, q.to, "Payments Collected", `${q.from} to ${q.to}`);
      if (view === "types") {
        return sendCsv(reply, meta, `payments-by-type-${q.from}-to-${q.to}`, summary.map((t) => ({ ...t, collected: money(t.collectedCents), refunded: money(t.refundedCents), net: money(t.cents) })),
          [["method", "Payment type"], ["count", "Payments"], ["collected", "Collected"], ["refunded", "Refunded"], ["net", "Net"]]);
      }
      if (view === "folios") {
        return sendCsv(reply, meta, `payments-by-folio-${q.from}-to-${q.to}`, byFolio.map(({ types, ...f }) => ({ ...f, net: money(f.cents), how: Object.entries(types).map(([k, v]) => `${k} ${money(v)}`).join("; ") })),
          [["folio", "Folio"], ["room", "Room"], ["guest", "Guest"], ["confirmation", "Confirmation"], ["count", "Payments"], ["how", "Paid with"], ["net", "Net"]]);
      }
      return sendCsv(reply, meta, `payments-${q.from}-to-${q.to}`, rows.map((r) => ({ ...r, amount: money(r.amountCents), net: money(r.signedCents) })),
        [["date", "Business date"], ["time", "Time (UTC)"], ["folio", "Folio"], ["room", "Room"], ["guest", "Guest"], ["confirmation", "Confirmation"], ["type", "Type"], ["purpose", "For"], ["payType", "Paid with"], ["card", "Card"], ["amount", "Amount"], ["net", "Net"], ["status", "Status"], ["authCode", "Auth"], ["reference", "Reference"], ["reason", "Reason"], ["clerk", "Clerk"]]);
    }
    return { from: q.from, to: q.to, rows, summary, byFolio, totalCents: summary.reduce((a, x) => a + x.cents, 0),
      collectedCents: summary.reduce((a, x) => a + x.collectedCents, 0), refundedCents: summary.reduce((a, x) => a + x.refundedCents, 0) };
  });

  // ---------------------------------------------------------------- Night audit reports (classic set)
  app.get("/reports/audit", { preHandler: can("report.financial") }, async () =>
    AUDIT_REPORTS.map((r) => ({ id: r.id, title: r.title, description: r.description, period: r.period })));

  app.get("/reports/audit/:id", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const qy = z.object({
      date: IsoDate.optional(), from: IsoDate.optional(), to: IsoDate.optional(),
      days: z.coerce.number().int().min(1).max(90).default(7), limit: z.coerce.number().min(0).max(100000).default(500),
      format: z.enum(["json", "csv", "html", "pdf"]).default("json"),
    }).parse(req.query);
    const [prop] = await db.select({ tz: s.properties.timezone, name: s.properties.name }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await bdOf(auth.propertyId);
    const date = qy.date ?? addDays(bd, -1);
    const from = qy.from ?? date, to = qy.to ?? from;
    if (to < from) throw new HttpError(400, "'To' is before 'From'");
    if (nightsBetween(from, to).length > 366) throw new HttpError(400, "Pick up to one year at a time");
    const out = await runAuditReport(db, auth.propertyId, id, { date, from, to, businessDate: bd, timezone: prop!.tz, days: qy.days, limitCents: Math.round(qy.limit * 100) });
    if (qy.format === "csv") {
      return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${id}-${id === "credit-limit" || id.startsWith("open") || id === "no-host" || id === "balance-payment" || id === "expiring-rates" ? bd : from === to ? from : `${from}-to-${to}`}.csv"`).send(reportCsv(out, { hotel: prop!.name, businessDate: from === to ? from : to, timezone: prop!.tz }));
    }
    if (qy.format === "html") return reply.header("content-type", "text/html; charset=utf-8").send(reportHtml(out, prop!.name));
    if (qy.format === "pdf") return sendPdf(reply, out, prop!.name, `${id}-${from}`);
    return out;
  });

  const sendPdf = async (reply: FastifyReply, out: ReportOut, hotel: string, name: string) =>
    reply.type("application/pdf").header("content-disposition", `attachment; filename="${name}.pdf"`)
      .send(await renderReportPdf(out as any, `${hotel} - printed ${new Date().toLocaleString("en-US")}`));

  // ---------------------------------------------------------------- Archived night audit reports (saved at close day)
  app.get("/reports/audit-archive", { preHandler: can("report.financial") }, async (req) => {
    const auth = requireAuth(req);
    return archiveIndex(db, auth.propertyId);
  });

  app.get("/reports/audit-archive/:date/:id", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const p = z.object({ date: IsoDate, id: z.string().max(40) }).parse(req.params);
    const q = z.object({ version: z.coerce.number().int().min(1).optional(), format: z.enum(["json", "csv", "html", "pdf"]).default("json") }).parse(req.query);
    const row = await archivedReport(db, auth.propertyId, p.date, p.id, q.version);
    if (!row) throw new HttpError(404, "No archived copy of this report for that date. Archives are made when the day is closed.");
    const out = { ...row.data, subtitle: `${row.data.subtitle} · archived ${row.createdAt.toLocaleString("en-US")} (version ${row.version})` };
    const [prop] = await db.select({ name: s.properties.name, tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    if (q.format === "csv") return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${p.id}-${p.date}-v${row.version}.csv"`).send(reportCsv(out, { hotel: prop!.name, businessDate: p.date, timezone: prop!.tz, printedAt: row.createdAt }));
    if (q.format === "html") return reply.header("content-type", "text/html; charset=utf-8").send(reportHtml(out, prop!.name));
    if (q.format === "pdf") return sendPdf(reply, out, prop!.name, `${p.id}-${p.date}-v${row.version}`);
    return { ...out, archived: { version: row.version, versions: row.versions, createdAt: row.createdAt } };
  });

  /** Save the reports for a closed date again (a new version; earlier versions stay). */
  app.post("/reports/audit-archive/:date", { preHandler: can("night_audit.run") }, async (req) => {
    const auth = requireAuth(req);
    const { date } = z.object({ date: IsoDate }).parse(req.params);
    const bd = await bdOf(auth.propertyId);
    if (date >= bd) throw new HttpError(409, "Only closed business dates can be archived.");
    const r = await archiveAuditReports(db, auth.propertyId, date, auth.user.id);
    await db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "report_archive.created", subjectType: "business_date", subjectId: date, after: r, ipAddress: req.ip }));
    return r;
  });

  // ---------------------------------------------------------------- Guest ledger & deposits (right now)
  app.get("/reports/ledger", { preHandler: can("report.financial") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { format } = z.object({ format: Format }).parse(req.query);
    const folios = rowsOf(await db.execute(sql`
      select f.folio_number, r.id as reservation_id, r.confirmation_number, r.status, r.arrival_date::text as arrival, r.departure_date::text as departure,
        g.first_name || ' ' || g.last_name as guest,
        (select rm.number from reservation_rooms rr join rooms rm on rm.id = rr.room_id where rr.reservation_id = r.id and rr.state = 'active' limit 1) as room,
        coalesce(sum(e.amount_cents),0)::bigint as balance
      from folios f join reservations r on r.id = f.reservation_id join guests g on g.id = r.primary_guest_id
      left join folio_entries e on e.folio_id = f.id
      where f.property_id = ${auth.propertyId} and f.status = 'open'
      group by f.id, r.id, g.id having coalesce(sum(e.amount_cents),0) <> 0 or r.status = 'checked_in'
      order by r.status, room`)).map((r: any) => ({
        folio: r.folio_number, reservationId: r.reservation_id, confirmation: r.confirmation_number, status: r.status, guest: r.guest, room: r.room,
        arrival: r.arrival, departure: r.departure, balanceCents: n(r.balance),
      }));
    const deposits = rowsOf(await db.execute(sql`
      select r.id as reservation_id, r.confirmation_number, r.status, g.first_name || ' ' || g.last_name as guest,
        sum(dt.amount_cents)::bigint as held,
        (select p.type || ':' || p.method || ':' || coalesce(p.card_brand,'') || ':' || coalesce(p.card_last4,'') from deposit_transactions d2 join payment_transactions p on p.id = d2.payment_transaction_id where d2.security_deposit_id = sd.id and d2.kind = 'hold' limit 1) as how
      from security_deposits sd join deposit_transactions dt on dt.security_deposit_id = sd.id
      join reservations r on r.id = sd.reservation_id join guests g on g.id = r.primary_guest_id
      where sd.property_id = ${auth.propertyId}
      group by sd.id, r.id, g.id having sum(dt.amount_cents) > 0 order by r.status`)).map((r: any) => {
        const [type, method, brand, last4] = String(r.how ?? "").split(":");
        return { reservationId: r.reservation_id, confirmation: r.confirmation_number, status: r.status, guest: r.guest, heldCents: n(r.held), how: type === "authorization" ? `Hold ${brand} ${last4}` : method === "card" ? `Charged ${brand} ${last4}` : "Cash" };
      });
    const result = {
      folios, deposits, totalBalanceCents: folios.reduce((a, f) => a + f.balanceCents, 0),
      totalDepositsCents: deposits.reduce((a, d) => a + d.heldCents, 0),
    };
    if (format === "csv") {
      return sendCsv(reply, await csvMeta(auth.propertyId, await bdOf(auth.propertyId), "Guest Ledger", "Open folios and deposits"), "guest-ledger", folios.map((f) => ({ ...f, balance: money(f.balanceCents) })),
        [["folio", "Folio"], ["confirmation", "Confirmation"], ["guest", "Guest"], ["room", "Room"], ["status", "Status"], ["arrival", "Arrival"], ["departure", "Departure"], ["balance", "Balance"]]);
    }
    return result;
  });
};
