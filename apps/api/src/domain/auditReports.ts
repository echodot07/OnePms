/**
 * Night Audit Reports, the same set as a classic PMS (Daily Activity, Department
 * Audit, Room Rate Audit, Open Authorizations …). Every report returns
 * titled sections of rows, so one screen, one CSV export and one print
 * layout serve them all. Money is in cents.
 */
import { and, eq, inArray } from "drizzle-orm";
import { sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";
import { addDays, nightsBetween } from "./dates.js";
import { buildAuditReport, departmentAudit, type Metrics } from "./auditReport.js";

/** figure = a number already written out ("$1,253.22", "84.50"), shown right-aligned. */
export type ColType = "text" | "money" | "int" | "pct" | "bool" | "figure";
export type Col = { key: string; label: string; type?: ColType };
export type Section = { title?: string; note?: string; columns: Col[]; rows: Record<string, unknown>[]; totals?: Record<string, unknown>; empty?: string };
/** onePage: printed and PDF copies are squeezed onto one sheet (Managers Report). */
export type ReportOut = { id: string; title: string; subtitle: string; sections: Section[]; notes?: string[]; onePage?: boolean };
export type Params = { date: string; from: string; to: string; businessDate: string; timezone: string; days: number; limitCents: number };
type Def = {
  id: string; title: string; description: string;
  /** date = one business date; range = from/to; now = right now (no date). */
  period: "date" | "range" | "now";
  run: (db: Db, pid: string, p: Params) => Promise<Omit<ReportOut, "id" | "title">>;
};

const n = (v: unknown) => Number(v ?? 0);
const rowsOf = (res: any): any[] => (Array.isArray(res) ? res : res.rows);
const q = async (db: Db, query: ReturnType<typeof sql>) => rowsOf(await db.execute(query));
/** "1 room", "3 rooms" */
const count = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
const sum = (rows: Record<string, unknown>[], key: string) => rows.reduce((a, r) => a + n(r[key]), 0);
const totalsOf = (rows: Record<string, unknown>[], keys: string[], label: Record<string, string> = {}) =>
  ({ ...label, ...Object.fromEntries(keys.map((k) => [k, sum(rows, k)])) });
const long = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
/** 9/25 */
const md = (d: string | null) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "");
const short = (d: string | null) => (d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");

function clock(t: Date | string | null, tz: string) {
  if (!t) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)).replace(",", "");
}

/** Midnight at the start of `date` in the hotel's time zone. */
function tzMidnight(date: string, tz: string) {
  const guess = new Date(date + "T00:00:00Z");
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(guess).map((x) => [x.type, x.value]));
  const local = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!);
  return new Date(guess.getTime() - (local - guess.getTime()));
}

/** A business day runs from the previous Close day to this one (or now, if still open). */
async function dayWindow(db: Db, pid: string, date: string, tz: string) {
  const audits = await db.select({ d: s.nightAudits.businessDate, at: s.nightAudits.completedAt }).from(s.nightAudits)
    .where(and(eq(s.nightAudits.propertyId, pid), inArray(s.nightAudits.businessDate, [addDays(date, -1), date]), eq(s.nightAudits.status, "completed")));
  const prev = audits.find((a) => a.d === addDays(date, -1))?.at;
  const cur = audits.find((a) => a.d === date)?.at;
  return { start: prev ?? tzMidnight(date, tz), end: cur ?? new Date() };
}

/** From the start of the first business day to the end of the last. */
async function rangeWindow(db: Db, pid: string, p: Params) {
  const a = await dayWindow(db, pid, p.from, p.timezone);
  return { start: a.start, end: p.to === p.from ? a.end : (await dayWindow(db, pid, p.to, p.timezone)).end };
}

const guestName = sql`(select g.last_name || ', ' || g.first_name from guests g where g.id = r.primary_guest_id)`;
const roomNo = sql`(select rm.number from reservation_rooms rr0 join rooms rm on rm.id = rr0.room_id where rr0.reservation_id = r.id and rr0.room_id is not null order by (rr0.state = 'active') desc, rr0.start_date desc limit 1)`;
const typeCode = sql`(select rt.code from reservation_rooms rr1 join room_types rt on rt.id = rr1.room_type_id where rr1.reservation_id = r.id order by (rr1.state = 'active') desc, rr1.start_date desc limit 1)`;
const balanceOf = sql`(select coalesce(sum(e.amount_cents), 0) from folio_entries e join folios f on f.id = e.folio_id where f.reservation_id = r.id)`;

const RES_COLS: Col[] = [{ key: "room", label: "Room" }, { key: "guest", label: "Guest" }, { key: "conf", label: "Confirmation" }];

// ---------------------------------------------------------------- Reports

const dailyActivity: Def = {
  id: "daily-activity", title: "Daily Activity", period: "range",
  description: "Arrivals, departures, no-shows, cancellations, new bookings and room moves for the days picked.",
  async run(db, pid, p) {
    const { start, end } = await rangeWindow(db, pid, p);
    const many = p.from !== p.to;
    const day: Col[] = many ? [{ key: "day", label: "Date" }] : [];
    const base = sql`select r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, ${typeCode} as type,
      r.arrival_date::text as arrival, r.departure_date::text as departure, (r.departure_date - r.arrival_date) as nights, r.channel,
      r.checked_in_at, r.checked_out_at, r.cancelled_at, r.cancellation_reason, r.created_at, r.adults, r.children, ${balanceOf} as balance
      from reservations r where r.property_id = ${pid} and not r.is_test`;
    const arrivals = await q(db, sql`${base} and r.arrival_date between ${p.from} and ${p.to} and r.status in ('checked_in','checked_out') order by r.arrival_date, room`);
    const departures = await q(db, sql`${base} and r.departure_date between ${p.from} and ${p.to} and r.status = 'checked_out' order by r.departure_date, room`);
    const noShows = await q(db, sql`${base} and r.arrival_date between ${p.from} and ${p.to} and r.status = 'no_show' order by r.arrival_date, guest`);
    const cancels = await q(db, sql`${base} and r.cancelled_at > ${start} and r.cancelled_at <= ${end} order by r.cancelled_at`);
    const made = await q(db, sql`${base} and r.created_at > ${start} and r.created_at <= ${end} order by r.created_at`);
    const moves = await q(db, sql`
      select r.confirmation_number as conf, ${guestName} as guest, e.details, e.created_at, coalesce(u.display_name, e.actor_system, 'System') as by
      from reservation_events e join reservations r on r.id = e.reservation_id and not r.is_test left join users u on u.id = e.actor_user_id
      where r.property_id = ${pid} and e.event_type in ('moved', 'room_moved') and e.created_at > ${start} and e.created_at <= ${end} order by e.created_at`);
    const res = (rows: any[], extra: (r: any) => Record<string, unknown>) => rows.map((r) => ({ room: r.room ?? "—", guest: r.guest, conf: r.conf, type: r.type, ...extra(r) }));
    return {
      subtitle: span(p),
      sections: [
        { title: `Arrivals (${arrivals.length})`, columns: [...day, ...RES_COLS, { key: "type", label: "Type" }, { key: "departure", label: "Departure" }, { key: "nights", label: "Nights", type: "int" }, { key: "guests", label: "Ad / Ch" }, { key: "how", label: "Came as" }, { key: "at", label: "Checked in" }],
          rows: res(arrivals, (r) => ({ day: short(r.arrival), departure: short(r.departure), nights: n(r.nights), guests: `${r.adults} / ${r.children}`, how: r.channel === "walk_in" ? "Walk-in" : "Reservation", at: clock(r.checked_in_at, p.timezone) })), empty: "No arrivals." },
        { title: `Departures (${departures.length})`, columns: [...day, ...RES_COLS, { key: "arrival", label: "Arrival" }, { key: "nights", label: "Nights", type: "int" }, { key: "balance", label: "Balance", type: "money" }, { key: "at", label: "Checked out" }],
          rows: res(departures, (r) => ({ day: short(r.departure), arrival: short(r.arrival), nights: n(r.nights), balance: n(r.balance), at: clock(r.checked_out_at, p.timezone) })), empty: "No departures." },
        { title: `No-shows (${noShows.length})`, columns: [...day, ...RES_COLS, { key: "departure", label: "Departure" }, { key: "nights", label: "Nights", type: "int" }],
          rows: res(noShows, (r) => ({ day: short(r.arrival), departure: short(r.departure), nights: n(r.nights) })), empty: "No no-shows." },
        { title: `Cancellations (${cancels.length})`, columns: [...RES_COLS, { key: "arrival", label: "Arrival" }, { key: "nights", label: "Nights", type: "int" }, { key: "reason", label: "Reason" }, { key: "at", label: "Cancelled" }],
          rows: res(cancels, (r) => ({ arrival: short(r.arrival), nights: n(r.nights), reason: r.cancellation_reason ?? "", at: clock(r.cancelled_at, p.timezone) })), empty: "No cancellations." },
        { title: `New reservations (${made.length})`, columns: [...RES_COLS, { key: "arrival", label: "Arrival" }, { key: "departure", label: "Departure" }, { key: "nights", label: "Nights", type: "int" }, { key: "channel", label: "Channel" }, { key: "at", label: "Booked" }],
          rows: res(made, (r) => ({ arrival: short(r.arrival), departure: short(r.departure), nights: n(r.nights), channel: String(r.channel).replace("_", " "), at: clock(r.created_at, p.timezone) })), empty: "No new reservations." },
        { title: `Room moves (${moves.length})`, columns: [{ key: "guest", label: "Guest" }, { key: "conf", label: "Confirmation" }, { key: "from", label: "From" }, { key: "to", label: "To" }, { key: "by", label: "By" }, { key: "at", label: "When" }],
          rows: moves.map((m: any) => ({ guest: m.guest, conf: m.conf, from: m.details?.from ?? m.details?.fromRoom ?? "", to: m.details?.to ?? m.details?.toRoom ?? m.details?.room ?? "", by: m.by, at: clock(m.created_at, p.timezone) })), empty: "No room moves." },
      ],
    };
  },
};

/** classic Department Audit columns. */
const deptCols: Col[] = [
  { key: "date", label: "Business Date" }, { key: "folio", label: "Folio #" }, { key: "room", label: "Room# / Acct#" }, { key: "time", label: "Post Date Time" },
  { key: "voucher", label: "Voucher" }, { key: "reference", label: "Reference" },
  { key: "gross", label: "Gross Posting", type: "money" }, { key: "void", label: "Void Amount", type: "money" }, { key: "adjust", label: "Adjust Amount", type: "money" }, { key: "net", label: "Net Posting", type: "money" },
  { key: "ledger", label: "Ledger" }, { key: "agent", label: "Agent" },
];
const recapCols: Col[] = [
  { key: "code", label: "Dept" }, { key: "type", label: "Type" }, { key: "name", label: "Description" },
  { key: "gross", label: "Gross", type: "money" }, { key: "void", label: "Corrected", type: "money" }, { key: "adjust", label: "Adjusted", type: "money" }, { key: "net", label: "Net", type: "money" },
  { key: "postings", label: "Postings", type: "int" }, { key: "corrections", label: "Corrections", type: "int" }, { key: "adjustments", label: "Adjustments", type: "int" },
  { key: "guestLedger", label: "Guest Ledger", type: "money" }, { key: "depLedger", label: "Dep Ledger", type: "money" }, { key: "cityLedger", label: "City Ledger", type: "money" },
];
/** "9/10/2026 - 9/30/2026", or the long date for one day. */
const span = (p: Params) => (p.from === p.to ? long(p.from) : `${short(p.from)} - ${short(p.to)}`);
const REPORT_HEAD = "Department: All, Shift: All, Agent: All, Sort By: Room Number";

const departmentAuditReport: Def = {
  id: "department-audit", title: "Department Audit", period: "range",
  description: "Every posting by department (payment type, tax, room, fee), sorted by room number, with a recap and ledger effects.",
  async run(db, pid, p) {
    const da = await departmentAudit(db, pid, p.from, p.timezone, p.to);
    return {
      subtitle: `${REPORT_HEAD} · ${span(p)}`,
      sections: [
        ...da.departments.map((d) => ({ title: `${d.name} - ${d.type}`, columns: deptCols, rows: d.lines as unknown as Record<string, unknown>[],
          totals: { date: "Totals", gross: d.totals.gross, void: d.totals.void, adjust: d.totals.adjust, net: d.totals.net } })),
        { title: "Recap", columns: recapCols, rows: da.departments.map((d) => ({ code: d.code, type: d.type, name: d.name, ...d.totals })), totals: { code: "Totals:", ...da.totals }, empty: "Nothing was posted." },
      ],
    };
  },
};

const departmentAuditTax: Def = {
  id: "department-audit-tax", title: "Department Audit with Tax", period: "range",
  description: "Every posting by department with the tax charged on it: net posting, tax and total, sorted by room number.",
  async run(db, pid, p) {
    const da = await departmentAudit(db, pid, p.from, p.timezone, p.to);
    const depts = da.departments.filter((d) => d.category !== "tax");
    const cols: Col[] = [
      { key: "date", label: "Business Date" }, { key: "folio", label: "Folio #" }, { key: "room", label: "Room# / Acct#" }, { key: "time", label: "Post Date Time" },
      { key: "voucher", label: "Voucher" }, { key: "reference", label: "Reference" }, { key: "status", label: "Posting Status" }, { key: "taxable", label: "Taxable", type: "bool" },
      { key: "net", label: "Net Posting", type: "money" }, { key: "tax", label: "Tax", type: "money" }, { key: "total", label: "Total", type: "money" }, { key: "agent", label: "Agent" },
    ];
    const recap = depts.map((d) => ({ code: d.code, type: d.type, name: d.name, postings: d.totals.postings + d.totals.corrections + d.totals.adjustments, net: d.totals.net, tax: d.totals.tax, total: d.totals.total }));
    return {
      subtitle: `${REPORT_HEAD} · ${span(p)}`,
      notes: ["Tax is shown on the posting it was charged for (room night, fee), so tax departments are not listed on their own."],
      sections: [
        ...depts.map((d) => ({ title: `${d.name} - ${d.type}`, columns: cols, rows: d.lines as unknown as Record<string, unknown>[],
          totals: { date: "Totals", net: d.totals.net, tax: d.totals.tax, total: d.totals.total } })),
        { title: "Recap", columns: [{ key: "code", label: "Dept" }, { key: "type", label: "Type" }, { key: "name", label: "Description" }, { key: "postings", label: "Postings", type: "int" },
          { key: "net", label: "Net Posting", type: "money" }, { key: "tax", label: "Tax", type: "money" }, { key: "total", label: "Total", type: "money" }],
          rows: recap, totals: totalsOf(recap, ["postings", "net", "tax", "total"], { code: "Totals:" }), empty: "Nothing was posted." },
      ],
    };
  },
};

const transactionTotals: Def = {
  id: "transaction-totals", title: "Transaction Totals", period: "range",
  description: "Totals for every transaction code: postings, voids, adjustments and net.",
  async run(db, pid, p) {
    const rows = (await q(db, sql`
      select e.transaction_code as code, coalesce(max(tc.name), e.transaction_code) as name, coalesce(max(tc.category), 'other') as category,
        count(*) filter (where e.kind not in ('reversal', 'adjustment'))::int as postings,
        coalesce(sum(e.amount_cents) filter (where e.kind not in ('reversal', 'adjustment')), 0)::bigint as gross,
        count(*) filter (where e.kind = 'reversal')::int as voids, coalesce(sum(e.amount_cents) filter (where e.kind = 'reversal'), 0)::bigint as void,
        count(*) filter (where e.kind = 'adjustment')::int as adjustments, coalesce(sum(e.amount_cents) filter (where e.kind = 'adjustment'), 0)::bigint as adjust,
        sum(e.amount_cents)::bigint as net
      from folio_entries e left join transaction_codes tc on tc.property_id = e.property_id and tc.code = e.transaction_code
      where e.property_id = ${pid} and e.business_date between ${p.from} and ${p.to}
      group by e.transaction_code order by max(tc.category), e.transaction_code`)).map((r: any) => ({
        code: r.code, name: r.name, category: r.category, postings: n(r.postings), gross: n(r.gross), voids: n(r.voids), void: n(r.void), adjustments: n(r.adjustments), adjust: n(r.adjust), net: n(r.net),
      }));
    const cols: Col[] = [{ key: "code", label: "Code" }, { key: "name", label: "Description" }, { key: "category", label: "Type" }, { key: "postings", label: "Postings", type: "int" }, { key: "gross", label: "Gross", type: "money" },
      { key: "voids", label: "Voids", type: "int" }, { key: "void", label: "Voided", type: "money" }, { key: "adjustments", label: "Adjustments", type: "int" }, { key: "adjust", label: "Adjusted", type: "money" }, { key: "net", label: "Net", type: "money" }];
    const charges = rows.filter((r) => !["payment", "deposit", "transfer"].includes(r.category));
    const credits = rows.filter((r) => ["payment", "deposit", "transfer"].includes(r.category));
    const keys = ["postings", "gross", "voids", "void", "adjustments", "adjust", "net"];
    return {
      subtitle: p.from === p.to ? long(p.from) : `${short(p.from)} to ${short(p.to)}`,
      sections: [
        { title: "Charges", columns: cols, rows: charges, totals: totalsOf(charges, keys, { name: "Total charges" }), empty: "No charges." },
        { title: "Payments, deposits & transfers", note: "Payments show as negative: they lower what guests owe.", columns: cols, rows: credits, totals: totalsOf(credits, keys, { name: "Total credits" }), empty: "No payments." },
      ],
    };
  },
};

const ledgerBalance: Def = {
  id: "ledger-balance", title: "Ledger Balance Reports", period: "range",
  description: "Guest, city and deposit ledgers: opening balance, the activity in the dates picked, closing balance, and who makes up the balance.",
  async run(db, pid, p) {
    const end = p.to;
    const [led] = await q(db, sql`
      select
        coalesce(sum(e.amount_cents) filter (where e.business_date < ${p.from} and f.reservation_id is not null), 0)::bigint as g_open,
        coalesce(sum(e.amount_cents) filter (where e.business_date between ${p.from} and ${p.to} and f.reservation_id is not null and tc.category in ('room', 'tax', 'fee')), 0)::bigint as g_charges,
        coalesce(sum(e.amount_cents) filter (where e.business_date between ${p.from} and ${p.to} and f.reservation_id is not null and tc.category = 'payment'), 0)::bigint as g_payments,
        coalesce(sum(e.amount_cents) filter (where e.business_date between ${p.from} and ${p.to} and f.reservation_id is not null and tc.category = 'deposit'), 0)::bigint as g_deposits,
        coalesce(sum(e.amount_cents) filter (where e.business_date between ${p.from} and ${p.to} and f.reservation_id is not null and coalesce(tc.category, 'other') not in ('room', 'tax', 'fee', 'payment', 'deposit')), 0)::bigint as g_other,
        coalesce(sum(e.amount_cents) filter (where e.business_date <= ${end} and f.reservation_id is not null), 0)::bigint as g_close,
        coalesce(sum(e.amount_cents) filter (where e.business_date < ${p.from} and f.reservation_id is null), 0)::bigint as c_open,
        coalesce(sum(e.amount_cents) filter (where e.business_date between ${p.from} and ${p.to} and f.reservation_id is null), 0)::bigint as c_day,
        coalesce(sum(e.amount_cents) filter (where e.business_date <= ${end} and f.reservation_id is null), 0)::bigint as c_close
      from folio_entries e join folios f on f.id = e.folio_id
      left join transaction_codes tc on tc.property_id = e.property_id and tc.code = e.transaction_code
      where e.property_id = ${pid}`);
    const [dep] = await q(db, sql`
      select coalesce(sum(dt.amount_cents) filter (where dt.business_date < ${p.from}), 0)::bigint as open,
        coalesce(sum(dt.amount_cents) filter (where dt.business_date between ${p.from} and ${p.to} and dt.kind = 'hold'), 0)::bigint as received,
        coalesce(sum(dt.amount_cents) filter (where dt.business_date between ${p.from} and ${p.to} and dt.kind = 'apply_to_folio'), 0)::bigint as applied,
        coalesce(sum(dt.amount_cents) filter (where dt.business_date between ${p.from} and ${p.to} and dt.kind in ('return', 'forfeit')), 0)::bigint as returned,
        coalesce(sum(dt.amount_cents) filter (where dt.business_date <= ${end}), 0)::bigint as close
      from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id where sd.property_id = ${pid}`);
    const folios = (await q(db, sql`
      select f.folio_number as folio, r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, r.status,
        r.arrival_date::text as arrival, r.departure_date::text as departure, sum(e.amount_cents)::bigint as balance
      from folio_entries e join folios f on f.id = e.folio_id join reservations r on r.id = f.reservation_id
      where e.property_id = ${pid} and e.business_date <= ${end}
      group by f.id, r.id having sum(e.amount_cents) <> 0 order by room nulls last, guest`)).map((r: any) => ({
        room: r.room ?? "—", guest: r.guest, conf: r.conf, folio: r.folio, status: String(r.status).replace("_", " "), arrival: short(r.arrival), departure: short(r.departure), balance: n(r.balance),
      }));
    const deposits = (await q(db, sql`
      select r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, r.status, sum(dt.amount_cents)::bigint as held
      from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id join reservations r on r.id = sd.reservation_id
      where sd.property_id = ${pid} and dt.business_date <= ${end} group by r.id having sum(dt.amount_cents) <> 0 order by room nulls last`)).map((r: any) => ({
        room: r.room ?? "—", guest: r.guest, conf: r.conf, status: String(r.status).replace("_", " "), held: n(r.held),
      }));
    const sumCols: Col[] = [{ key: "ledger", label: "Ledger" }, { key: "open", label: "Opening", type: "money" }, { key: "charges", label: "Charges", type: "money" }, { key: "payments", label: "Payments", type: "money" },
      { key: "deposits", label: "Deposits", type: "money" }, { key: "other", label: "Transfers / other", type: "money" }, { key: "close", label: "Closing", type: "money" }];
    const summary = [
      { ledger: "Guest ledger", open: n(led?.g_open), charges: n(led?.g_charges), payments: n(led?.g_payments), deposits: n(led?.g_deposits), other: n(led?.g_other), close: n(led?.g_close) },
      { ledger: "City ledger", open: n(led?.c_open), charges: n(led?.c_day), payments: 0, deposits: 0, other: 0, close: n(led?.c_close) },
      { ledger: "Deposit ledger", open: n(dep?.open), charges: 0, payments: n(dep?.received), deposits: n(dep?.applied), other: n(dep?.returned), close: n(dep?.close) },
    ];
    return {
      subtitle: p.from === p.to ? `Balances at the close of ${long(p.to)}` : `${span(p)} · closing balances at the end of ${long(p.to)}`,
      notes: ["Guest ledger: charges add, payments subtract. Deposit ledger: deposits taken add; deposits applied to folios, returned or kept subtract."],
      sections: [
        { title: "Summary", columns: sumCols, rows: summary },
        { title: `Guest ledger detail (${folios.length} folios)`, columns: [...RES_COLS, { key: "folio", label: "Folio #" }, { key: "status", label: "Status" }, { key: "arrival", label: "Arrival" }, { key: "departure", label: "Departure" }, { key: "balance", label: "Balance", type: "money" }],
          rows: folios, totals: totalsOf(folios, ["balance"], { guest: "Total" }), empty: "No open balances." },
        { title: `Deposit ledger detail (${deposits.length})`, columns: [...RES_COLS, { key: "status", label: "Status" }, { key: "held", label: "Held", type: "money" }],
          rows: deposits, totals: totalsOf(deposits, ["held"], { guest: "Total" }), empty: "No deposits held." },
      ],
    };
  },
};

const depositsDue: Def = {
  id: "deposits", title: "Deposits Due/Received", period: "range",
  description: "Deposits taken or returned in the dates picked, and upcoming arrivals whose deposit isn't in yet.",
  async run(db, pid, p) {
    const received = (await q(db, sql`
      select dt.kind, dt.amount_cents, dt.created_at, dt.reason, r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room,
        p.method, p.type, p.card_brand as brand, p.card_last4 as last4, coalesce(u.display_name, 'System') as by
      from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id join reservations r on r.id = sd.reservation_id
      left join payment_transactions p on p.id = dt.payment_transaction_id left join users u on u.id = dt.created_by
      where sd.property_id = ${pid} and dt.business_date between ${p.from} and ${p.to} order by dt.created_at`)).map((r: any) => ({
        room: r.room ?? "—", guest: r.guest, conf: r.conf,
        what: ({ hold: "Received", apply_to_folio: "Applied to folio", return: "Returned", forfeit: "Kept (forfeited)" } as Record<string, string>)[r.kind] ?? r.kind,
        how: r.method === "card" ? `${r.type === "authorization" ? "Card hold" : "Card"} ${r.brand ?? ""} ${r.last4 ?? ""}`.trim() : r.method ?? "", amount: n(r.amount_cents), by: r.by, at: clock(r.created_at, p.timezone),
      }));
    const [prop] = await db.select({ dflt: s.properties.securityDepositCents }).from(s.properties).where(eq(s.properties.id, pid));
    const until = addDays(p.to, p.days);
    const due = (await q(db, sql`
      select r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, r.arrival_date::text as arrival, r.departure_date::text as departure,
        (select max(sd.required_cents) from security_deposits sd where sd.reservation_id = r.id) as required,
        (select coalesce(sum(dt.amount_cents), 0) from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id where sd.reservation_id = r.id) as held,
        r.payment_type
      from reservations r where r.property_id = ${pid} and not r.is_test and r.status = 'confirmed' and r.arrival_date > ${p.to} and r.arrival_date <= ${until}
      order by r.arrival_date, guest`)).map((r: any) => {
        const required = r.required == null ? n(prop?.dflt) : n(r.required);
        return { room: r.room ?? "—", guest: r.guest, conf: r.conf, arrival: short(r.arrival), departure: short(r.departure), payBy: r.payment_type ?? "", required, held: n(r.held), due: Math.max(0, required - n(r.held)) };
      }).filter((r) => r.due > 0);
    return {
      subtitle: span(p),
      sections: [
        { title: p.from === p.to ? "Received / returned today" : "Received / returned", columns: [...RES_COLS, { key: "what", label: "What" }, { key: "how", label: "How" }, { key: "amount", label: "Amount", type: "money" }, { key: "by", label: "By" }, { key: "at", label: "When" }],
          rows: received, totals: totalsOf(received, ["amount"], { guest: "Net" }), empty: "No deposit activity." },
        { title: `Due: arrivals in the next ${p.days} days without their deposit`, columns: [...RES_COLS, { key: "arrival", label: "Arrival" }, { key: "departure", label: "Departure" }, { key: "payBy", label: "Pay by" }, { key: "required", label: "Required", type: "money" }, { key: "held", label: "Held", type: "money" }, { key: "due", label: "Due", type: "money" }],
          rows: due, totals: totalsOf(due, ["required", "held", "due"], { guest: "Total" }), empty: "Every upcoming arrival has its deposit." },
      ],
    };
  },
};

/** One row per room per night occupied, with the rate code's price next to the rate charged. */
async function rateNights(db: Db, pid: string, from: string, to: string) {
  return (await q(db, sql`
    select r.id, nr.stay_date::text as night, r.confirmation_number as conf, ${guestName} as guest, rm.number as room, rt.code as type, r.status,
      coalesce(np.code, rp.code) as rate_code, nr.amount_cents as rate, nr.is_override, nr.is_complimentary, nr.is_confidential, r.tax_exempt,
      coalesce(dr.amount_cents, pp.nightly_cents) as standard,
      (select sum(e.amount_cents) from folio_entries e join folios f on f.id = e.folio_id where f.reservation_id = r.id and e.transaction_code = 'RM' and e.stay_date = nr.stay_date) as charged
    from reservation_rooms rr
    join reservations r on r.id = rr.reservation_id and not r.is_test
    join reservation_nightly_rates nr on nr.reservation_room_id = rr.id and nr.stay_date between ${from} and ${to} and nr.stay_date >= rr.start_date and nr.stay_date < rr.end_date
    left join rooms rm on rm.id = rr.room_id
    join room_types rt on rt.id = rr.room_type_id
    join rate_plans rp on rp.id = rr.rate_plan_id
    left join rate_plans np on np.id = nr.rate_plan_id
    left join rate_plan_prices pp on pp.rate_plan_id = coalesce(nr.rate_plan_id, rr.rate_plan_id) and pp.room_type_id = rr.room_type_id
    left join daily_rates dr on dr.rate_plan_id = coalesce(nr.rate_plan_id, rr.rate_plan_id) and dr.room_type_id = rr.room_type_id and dr.stay_date = nr.stay_date
    where r.property_id = ${pid} and rr.state <> 'cancelled' and rr.start_date <= ${to} and rr.end_date > ${from}
      and r.status in ('checked_in', 'checked_out', 'confirmed')
    order by nr.stay_date, length(rm.number), rm.number`)).map((r: any) => ({
      night: short(r.night), room: r.room ?? "—", guest: r.guest, conf: r.conf, type: r.type, status: String(r.status).replace("_", " "), rateCode: r.rate_code,
      standard: r.standard == null ? null : n(r.standard), rate: n(r.rate), variance: r.standard == null ? 0 : n(r.rate) - n(r.standard),
      charged: r.charged == null ? null : n(r.charged), override: !!r.is_override, comp: !!r.is_complimentary, confidential: !!r.is_confidential, exempt: !!r.tax_exempt,
    }));
}
const rateCols = (p: Params): Col[] => [...(p.from === p.to ? [] : [{ key: "night", label: "Night" }]), ...RES_COLS, { key: "type", label: "Type" }, { key: "rateCode", label: "Rate code" }, { key: "standard", label: "Rate code price", type: "money" }, { key: "rate", label: "Rate", type: "money" },
  { key: "variance", label: "Variance", type: "money" }, { key: "charged", label: "Posted", type: "money" }, { key: "override", label: "Override", type: "bool" }, { key: "comp", label: "Comp", type: "bool" }, { key: "exempt", label: "Tax exempt", type: "bool" }];

const roomRateAudit: Def = {
  id: "room-rate-audit", title: "Room Rate Audit", period: "range",
  description: "Every occupied room for each night with its rate code, rate, and what was posted.",
  async run(db, pid, p) {
    const rows = await rateNights(db, pid, p.from, p.to);
    return {
      subtitle: span(p),
      notes: ["Posted is the room charge on the folio for this night. It stays blank until Close day posts it."],
      sections: [{ columns: rateCols(p), rows, totals: { ...totalsOf(rows, ["rate", "variance", "charged"], { guest: count(rows.length, p.from === p.to ? "room" : "room night") }) }, empty: "No rooms occupied." }],
    };
  },
};

const roomRateVariance: Def = {
  id: "room-rate-variance", title: "Room Rate Variance", period: "range",
  description: "Rooms whose rate differs from their rate code's price (overrides, comps, discounts).",
  async run(db, pid, p) {
    const rows = (await rateNights(db, pid, p.from, p.to)).filter((r) => r.variance !== 0 || r.override || r.comp);
    return { subtitle: span(p), sections: [{ columns: rateCols(p), rows, totals: totalsOf(rows, ["rate", "variance"], { guest: count(rows.length, p.from === p.to ? "room" : "room night") }), empty: "Every room is at its rate code's price." }] };
  },
};

const taxExempt: Def = {
  id: "tax-exempt", title: "Tax Exempt", period: "range",
  description: "Tax exempt stays (long stays past 30 nights, or marked exempt by a manager): one line per stay, rate code and tax code, the revenue and the tax not charged, then a summary by tax code.",
  async run(db, pid, p) {
    const raw = await q(db, sql`
      select f.folio_number as folio, ${guestName} as guest, ${roomNo} as room, coalesce(rp.code, '') as rate_code,
        coalesce(rtc.name, e.transaction_code) as revenue_code, tr.code as tax_code, max(tr.name) as tax_name,
        min(e.stay_date)::text as start_date, max(e.stay_date)::text as end_date,
        sum(t.taxable_amount_cents)::bigint as revenue,
        sum(round(t.taxable_amount_cents * coalesce(tr.rate_percent, 0) / 100.0) + coalesce(tr.flat_amount_cents, 0))::bigint as exempt,
        max(t.exempt_reason) as reason, max(r.tax_exempt_id) as doc
      from tax_transactions t join tax_rules tr on tr.id = t.tax_rule_id join folio_entries e on e.id = t.folio_entry_id
      join folios f on f.id = e.folio_id join reservations r on r.id = f.reservation_id
      left join reservation_rooms rr on rr.reservation_id = r.id and rr.state <> 'cancelled' and e.stay_date >= rr.start_date and e.stay_date < rr.end_date
      left join rate_plans rp on rp.id = rr.rate_plan_id
      left join transaction_codes rtc on rtc.property_id = e.property_id and rtc.code = e.transaction_code
      where t.property_id = ${pid} and t.is_exempt and t.business_date between ${p.from} and ${p.to}
      group by r.id, f.folio_number, rp.code, rtc.name, e.transaction_code, tr.code
      order by guest, start_date, tax_code`);
    const why = (x: unknown) => (String(x ?? "").startsWith("manual") ? `Manager: ${String(x).replace(/^manual:\s*/, "") || "exempt"}` : "Long stay (night 31+)");
    const rows = raw.map((r: any) => ({
      guest: r.guest, room: r.room ?? "—", start: short(r.start_date), end: short(r.end_date), folio: r.folio, rateCode: r.rate_code, revenueCode: r.revenue_code,
      revenue: n(r.revenue), taxCode: r.tax_code, exempt: n(r.exempt), document: r.doc ?? "", reason: why(r.reason),
    }));
    // Revenue counts once per stay line (it repeats on each tax code).
    const seen = new Set<string>();
    const revenueTotal = raw.reduce((a: number, r: any) => { const k = `${r.folio}|${r.rate_code}|${r.start_date}|${r.end_date}`; if (seen.has(k)) return a; seen.add(k); return a + n(r.revenue); }, 0);
    const byCode = new Map<string, { taxCode: string; description: string; exempt: number }>();
    for (const r of raw) { const x = byCode.get(r.tax_code) ?? { taxCode: r.tax_code, description: r.tax_name, exempt: 0 }; x.exempt += n(r.exempt); byCode.set(r.tax_code, x); }
    const summary = [...byCode.values()].sort((x, y) => x.taxCode.localeCompare(y.taxCode));
    return {
      subtitle: p.from === p.to ? long(p.from) : `${short(p.from)} to ${short(p.to)}`,
      sections: [
        { title: "Tax Exempt Stays",
          columns: [{ key: "guest", label: "Guest Name" }, { key: "room", label: "Room" }, { key: "start", label: "Start Date" }, { key: "end", label: "End Date" }, { key: "folio", label: "Folio #" },
            { key: "rateCode", label: "Rate Code" }, { key: "revenueCode", label: "Revenue Code" }, { key: "revenue", label: "Revenue(Net)", type: "money" }, { key: "taxCode", label: "Tax Code" },
            { key: "exempt", label: "Exempt Amount", type: "money" }, { key: "document", label: "Tax Document" }, { key: "reason", label: "Reason" }],
          rows, totals: { guest: "Totals", revenue: revenueTotal, exempt: sum(rows, "exempt") }, empty: "No tax-exempt stays." },
        { title: "Tax Code Summary", columns: [{ key: "taxCode", label: "Tax Code" }, { key: "description", label: "Tax Description" }, { key: "exempt", label: "Exempt Amount", type: "money" }],
          rows: summary, totals: { taxCode: "Total", exempt: sum(summary, "exempt") }, empty: "No tax-exempt stays." },
      ],
    };
  },
};

const MANAGER: [string, [string, (m: Metrics) => number, ColType][]][] = [
  ["Revenue", [
    ["Room Revenue (Net)", (m) => m.revenue.roomNet, "money"], ["Room Revenue (Gross)", (m) => m.revenue.roomGross, "money"], ["Room Rev. Adjustments", (m) => m.revenue.roomAdjust, "money"],
    ["Other Revenue (Net)", (m) => m.revenue.otherNet, "money"], ["Other Revenue (Gross)", (m) => m.revenue.otherGross, "money"], ["Other Rev. Adjustments", (m) => m.revenue.otherAdjust, "money"],
    ["Total Net Revenue", (m) => m.revenue.totalNet, "money"], ["Total Net Taxes", (m) => m.revenue.taxNet, "money"], ["Total Net Adjustments", (m) => m.revenue.adjustments, "money"]]],
  ["Payment", [["Cash", (m) => m.payments.cash, "money"], ["Credit Cards Total", (m) => m.payments.card, "money"], ["Checks", (m) => m.payments.check, "money"], ["Paid Out", (m) => m.payments.paidOut, "money"], ["Total Payments", (m) => m.payments.total, "money"]]],
  ["Room Inventory", [["Total Rooms", (m) => m.rooms.total, "int"], ["Vacant Rooms", (m) => m.rooms.vacant, "int"], ["Total Occupied Rooms", (m) => m.rooms.occupied, "int"], ["Group Rooms Occupied", (m) => m.rooms.groupOccupied, "int"], ["Out of Order Rooms", (m) => m.rooms.outOfOrder, "int"], ["Day Use Rooms", (m) => m.rooms.dayUse, "int"]]],
  ["Guest Activity", [["Arrivals", (m) => m.activity.arrivals, "int"], ["Walk-In Arrivals", (m) => m.activity.walkIns, "int"], ["Group Arrivals", (m) => m.activity.groupArrivals, "int"], ["Departures", (m) => m.activity.departures, "int"],
    ["Group Departures", (m) => m.activity.groupDepartures, "int"], ["Comp Rooms", (m) => m.activity.comps, "int"], ["No Show", (m) => m.activity.noShows, "int"], ["Average LOS", (m) => m.activity.averageLos, "pct"],
    ["Adults", (m) => m.activity.adults, "int"], ["Children", (m) => m.activity.children, "int"]]],
  ["Statistics", [["Rooms Sold", (m) => m.stats.roomsSold, "int"], ["Occupancy (%)", (m) => m.stats.occupancy, "pct"], ["Occ (%) without OOO", (m) => m.stats.occupancyWithoutOoo, "pct"], ["ESOC (% 7+)", (m) => m.stats.extendedStay, "pct"],
    ["ADR (Net Room)", (m) => m.stats.adrNet, "money"], ["ADR (Gross Room)", (m) => m.stats.adrGross, "money"], ["ADR (Net w/Comps)", (m) => m.stats.adrNetWithComps, "money"], ["ADR (Gross w/Comps)", (m) => m.stats.adrGrossWithComps, "money"],
    ["RevPAR (Net Room)", (m) => m.stats.revparNet, "money"], ["RevPAR (Gross Room)", (m) => m.stats.revparGross, "money"], ["AWR (Net Room)", (m) => m.stats.awrNet, "money"], ["RevPAW (Net Room)", (m) => m.stats.revpawNet, "money"]]],
];

const managersReport: Def = {
  id: "managers", title: "Managers Report", period: "date",
  description: "Revenue, payments, rooms, guest activity and statistics: today, period to date, year to date and last year, plus a 7-night forecast.",
  async run(db, pid, p) {
    const r = await buildAuditReport(db, pid, p.date);
    const cols = [["today", "Today"], ["ptd", "Period To Date"], ["ytd", "Year To Date"], ["lyToday", "Last Year Today"], ["lyPtd", "Last Year PTD"], ["lyYtd", "Last Year YTD"]] as const;
    return {
      subtitle: long(p.date), onePage: true,
      notes: ["Day-use and comp rooms count as rooms sold. Out-of-order rooms are included in RevPAR."],
      sections: [
        ...MANAGER.map(([title, lines]) => ({
          title,
          columns: [{ key: "item", label: "" }, ...cols.map(([k, l]) => ({ key: k, label: l, type: "figure" as const }))],
          rows: lines.map(([label, f, type]) => ({ item: label, ...Object.fromEntries(cols.map(([k]) => [k, fmtCell(f(r.columns[k]), type)])) })),
        })),
        { title: "Forecast", columns: [{ key: "night", label: "Night" }, { key: "arrivals", label: "Arrivals", type: "int" }, { key: "departures", label: "Depart.", type: "int" }, { key: "stayOvers", label: "Stay Overs", type: "int" },
          { key: "roomsSold", label: "Rooms Sold", type: "int" }, { key: "occupancy", label: "Occupancy %", type: "pct" }, { key: "adr", label: "ADR", type: "money" }, { key: "revpar", label: "RevPAR", type: "money" }, { key: "awr", label: "AWR", type: "money" }, { key: "revpaw", label: "RevPAW", type: "money" }],
          rows: r.forecast.map((f) => ({ ...f, night: new Date(f.date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric", timeZone: "UTC" }) })) },
      ],
    };
  },
};
function fmtCell(v: number, type: ColType) {
  if (type === "money") return v < 0 ? `($${(-v / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })})` : `$${(v / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
  if (type === "pct") return v.toFixed(2);
  return v.toLocaleString("en-US");
}

const creditLimit: Def = {
  id: "credit-limit", title: "Credit Limit Exception", period: "now",
  description: "In-house guests who owe more than the credit limit.",
  async run(db, pid, p) {
    const rows = (await q(db, sql`
      select r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, r.arrival_date::text as arrival, r.departure_date::text as departure,
        r.next_payment_due::text as pay_due, r.payment_type, ${balanceOf} as balance,
        (select max(pt.created_at) from payment_transactions pt join folios f on f.id = pt.folio_id where f.reservation_id = r.id and pt.status = 'approved' and pt.type in ('sale', 'capture', 'cash', 'check')) as last_paid
      from reservations r where r.property_id = ${pid} and not r.is_test and r.status = 'checked_in'`))
      .map((r: any) => ({ room: r.room ?? "—", guest: r.guest, conf: r.conf, arrival: short(r.arrival), departure: short(r.departure), payBy: r.payment_type ?? "", payDue: short(r.pay_due),
        lastPaid: r.last_paid ? clock(r.last_paid, p.timezone) : "Never", balance: n(r.balance), over: n(r.balance) - p.limitCents }))
      .filter((r) => r.balance > p.limitCents).sort((a, b) => b.over - a.over);
    return {
      subtitle: `Credit limit $${(p.limitCents / 100).toFixed(2)} · as of now`,
      sections: [{ columns: [...RES_COLS, { key: "arrival", label: "Arrival" }, { key: "departure", label: "Departure" }, { key: "payBy", label: "Pay by" }, { key: "payDue", label: "Payment due" }, { key: "lastPaid", label: "Last payment" }, { key: "balance", label: "Balance", type: "money" }, { key: "over", label: "Over limit", type: "money" }],
        rows, totals: totalsOf(rows, ["balance", "over"], { guest: count(rows.length, "guest") }), empty: "No in-house guest is over the limit." }],
    };
  },
};

const voided: Def = {
  id: "voided", title: "Voided Transactions", period: "range",
  description: "Charges reversed or adjusted, and card payments voided or refunded, with who did it.",
  async run(db, pid, p) {
    const entries = (await q(db, sql`
      select e.kind, e.transaction_code as code, e.description, e.amount_cents, e.created_at, o.description as original, o.amount_cents as original_amount,
        f.folio_number as folio, r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, coalesce(u.display_name, e.posted_by_system, 'System') as by
      from folio_entries e join folios f on f.id = e.folio_id left join reservations r on r.id = f.reservation_id
      left join folio_entries o on o.id = e.reverses_entry_id left join users u on u.id = e.posted_by
      where e.property_id = ${pid} and e.business_date between ${p.from} and ${p.to} and e.kind in ('reversal', 'adjustment') order by e.created_at`)).map((r: any) => ({
        room: r.room ?? "—", guest: r.guest ?? "", conf: r.conf ?? "", folio: r.folio, what: r.kind === "reversal" ? "Void" : "Adjustment", code: r.code,
        original: r.original ?? "", originalAmount: r.original_amount == null ? null : n(r.original_amount), amount: n(r.amount_cents), reason: r.description, by: r.by, at: clock(r.created_at, p.timezone),
      }));
    const payments = (await q(db, sql`
      select pt.type, pt.amount_cents, pt.created_at, pt.reason, pt.card_brand as brand, pt.card_last4 as last4, pt.method, pt.purpose,
        r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, coalesce(u.display_name, 'System') as by
      from payment_transactions pt left join folios f on f.id = pt.folio_id left join reservations r on r.id = f.reservation_id left join users u on u.id = pt.created_by
      where pt.property_id = ${pid} and pt.business_date between ${p.from} and ${p.to} and pt.type in ('void', 'refund') and pt.status = 'approved' order by pt.created_at`)).map((r: any) => ({
        room: r.room ?? "—", guest: r.guest ?? "", conf: r.conf ?? "", what: r.type === "void" ? "Void" : "Refund", for: r.purpose === "deposit" ? "Deposit" : "Folio",
        card: r.method === "card" ? `${r.brand ?? ""} ${r.last4 ?? ""}`.trim() : r.method, amount: n(r.amount_cents), reason: r.reason ?? "", by: r.by, at: clock(r.created_at, p.timezone),
      }));
    return {
      subtitle: span(p),
      sections: [
        { title: "Folio voids & adjustments", columns: [...RES_COLS, { key: "folio", label: "Folio #" }, { key: "what", label: "What" }, { key: "original", label: "Original charge" }, { key: "originalAmount", label: "Original", type: "money" }, { key: "amount", label: "Amount", type: "money" }, { key: "reason", label: "Reason" }, { key: "by", label: "By" }, { key: "at", label: "When" }],
          rows: entries, totals: totalsOf(entries, ["amount"], { guest: count(entries.length, "correction") }), empty: "No voids or adjustments." },
        { title: "Card voids & refunds", columns: [...RES_COLS, { key: "what", label: "What" }, { key: "for", label: "For" }, { key: "card", label: "Card / method" }, { key: "amount", label: "Amount", type: "money" }, { key: "reason", label: "Reason" }, { key: "by", label: "By" }, { key: "at", label: "When" }],
          rows: payments, totals: totalsOf(payments, ["amount"], { guest: `${payments.length}` }), empty: "No card voids or refunds." },
      ],
    };
  },
};

const noHost: Def = {
  id: "no-host", title: "No Host Confirmations", period: "now",
  description: "SHR (central reservations) messages that didn't go through, so SHR and OnePMS may disagree.",
  async run(db, pid, p) {
    const rows = (await q(db, sql`
      select m.created_at, m.direction, m.message_type, m.crs_confirmation, m.status, m.attempt_count, m.last_error, m.mode,
        r.confirmation_number as conf, ${guestName} as guest, r.arrival_date::text as arrival
      from crs_messages m left join reservations r on r.id = m.reservation_id
      where m.property_id = ${pid} and not m.is_test and m.status not in ('succeeded', 'ignored_duplicate')
        -- Rate / availability updates simply waiting in the outbox aren't a disagreement yet; failed ones are.
        and not (left(m.message_type, 4) = 'ari_' and m.status in ('queued', 'processing'))
      order by m.created_at`)).map((r: any) => ({
        at: clock(r.created_at, p.timezone), direction: r.direction === "inbound" ? "From SHR" : "To SHR", type: String(r.message_type).replace("res_", "reservation ").replace("ari_", "rates/availability ").replace("_", " "),
        shr: r.crs_confirmation ?? "", conf: r.conf ?? "", guest: r.guest ?? "", arrival: short(r.arrival), status: String(r.status).replace("_", " "), attempts: n(r.attempt_count), error: r.last_error ?? "", mode: r.mode,
      }));
    return {
      subtitle: "Right now",
      notes: ["SHR runs in simulation until the SHR credentials arrive, so this stays empty until then."],
      sections: [{ columns: [{ key: "at", label: "When" }, { key: "direction", label: "Direction" }, { key: "type", label: "Message" }, { key: "shr", label: "SHR #" }, { key: "conf", label: "Confirmation" }, { key: "guest", label: "Guest" }, { key: "arrival", label: "Arrival" }, { key: "status", label: "Status" }, { key: "attempts", label: "Tries", type: "int" }, { key: "error", label: "Problem" }],
        rows, empty: "Every SHR message went through." }],
    };
  },
};

const balancePayment: Def = {
  id: "balance-payment", title: "Balance/Payment Reports", period: "now",
  description: "In-house guests' balances, when their next payment is due, and their last payment.",
  async run(db, pid, p) {
    const rows = (await q(db, sql`
      select r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, r.arrival_date::text as arrival, r.departure_date::text as departure,
        r.next_payment_due::text as pay_due, r.payment_type, ${balanceOf} as balance,
        (select pt.amount_cents from payment_transactions pt join folios f on f.id = pt.folio_id where f.reservation_id = r.id and pt.status = 'approved' and pt.type in ('sale', 'capture', 'cash', 'check') order by pt.created_at desc limit 1) as last_amount,
        (select pt.business_date::text from payment_transactions pt join folios f on f.id = pt.folio_id where f.reservation_id = r.id and pt.status = 'approved' and pt.type in ('sale', 'capture', 'cash', 'check') order by pt.created_at desc limit 1) as last_date
      from reservations r where r.property_id = ${pid} and not r.is_test and r.status = 'checked_in'`)).map((r: any) => {
        const days = r.pay_due ? Math.round((Date.parse(r.pay_due) - Date.parse(p.businessDate)) / 86_400_000) : null;
        return {
          room: r.room ?? "—", guest: r.guest, conf: r.conf, arrival: short(r.arrival), departure: short(r.departure), payBy: r.payment_type ?? "",
          payDue: short(r.pay_due), status: r.pay_due == null ? "" : r.pay_due < p.businessDate ? "Overdue" : r.pay_due === p.businessDate ? "Due today" : `In ${days} day${days === 1 ? "" : "s"}`,
          lastPaid: r.last_date ? short(r.last_date) : "Never", lastAmount: r.last_amount == null ? null : n(r.last_amount), balance: n(r.balance), sortDue: r.pay_due ?? "9999",
        };
      }).sort((a, b) => (a.sortDue === b.sortDue ? b.balance - a.balance : a.sortDue < b.sortDue ? -1 : 1));
    const clean = rows.map(({ sortDue: _, ...r }) => r);
    const owing = clean.filter((r) => r.balance > 0);
    return {
      subtitle: `In-house guests · business date ${short(p.businessDate)}`,
      sections: [
        { title: `Balance due (${owing.length})`, columns: [...RES_COLS, { key: "departure", label: "Departure" }, { key: "payBy", label: "Pay by" }, { key: "payDue", label: "Next payment due" }, { key: "status", label: "" }, { key: "lastPaid", label: "Last paid" }, { key: "lastAmount", label: "Last amount", type: "money" }, { key: "balance", label: "Balance", type: "money" }],
          rows: owing, totals: totalsOf(owing, ["balance"], { guest: "Total owed" }), empty: "Nobody owes anything." },
        { title: `Paid up or in credit (${clean.length - owing.length})`, columns: [...RES_COLS, { key: "departure", label: "Departure" }, { key: "payDue", label: "Next payment due" }, { key: "status", label: "" }, { key: "lastPaid", label: "Last paid" }, { key: "balance", label: "Balance", type: "money" }],
          rows: clean.filter((r) => r.balance <= 0), empty: "None." },
      ],
    };
  },
};

const taxReport: Def = {
  id: "tax", title: "Tax Report", period: "range",
  description: "By tax code: tax posted, expired, exempted and the exempted revenue; then a summary of tax-exempt reasons.",
  async run(db, pid, p) {
    const rows = (await q(db, sql`
      select tr.code, max(tr.name) as name, max(tr.rate_percent)::float as rate,
        coalesce(sum(t.taxable_amount_cents) filter (where not t.is_exempt), 0)::bigint as taxable, coalesce(sum(t.tax_amount_cents), 0)::bigint as tax,
        coalesce(sum(round(t.taxable_amount_cents * coalesce(tr.rate_percent, 0) / 100.0) + coalesce(tr.flat_amount_cents, 0)) filter (where t.is_exempt), 0)::bigint as exempted,
        coalesce(sum(t.taxable_amount_cents) filter (where t.is_exempt), 0)::bigint as exempt, count(*) filter (where t.is_exempt)::int as exempt_nights
      from tax_transactions t join tax_rules tr on tr.id = t.tax_rule_id
      where t.property_id = ${pid} and t.business_date between ${p.from} and ${p.to} group by tr.code order by tr.code`)).map((r: any) => ({
        code: r.code, name: r.name, rate: r.rate == null ? "" : `${n(r.rate)}%`, taxable: n(r.taxable), tax: n(r.tax), expired: 0, exempted: n(r.exempted), exempt: n(r.exempt), exemptNights: n(r.exempt_nights),
      }));
    // Exempt revenue once per room night (not once per tax code).
    const reasons = (await q(db, sql`
      select coalesce(x.reason, '') as reason, count(distinct x.res)::int as stays, coalesce(sum(x.taxable), 0)::bigint as revenue from (
        select e.id, max(t.exempt_reason) as reason, max(f.reservation_id::text) as res, max(t.taxable_amount_cents) as taxable
        from tax_transactions t join folio_entries e on e.id = t.folio_entry_id join folios f on f.id = e.folio_id
        where t.property_id = ${pid} and t.is_exempt and t.business_date between ${p.from} and ${p.to} group by e.id) x
      group by coalesce(x.reason, '') order by 1`)).map((r: any) => {
        const manual = String(r.reason).startsWith("manual");
        return { reasonCode: manual ? "Manager" : "Permanent Guest", description: manual ? String(r.reason).replace(/^manual:\s*/, "") || "Marked exempt" : "Perm Guest (night 31+)", stays: n(r.stays), revenue: n(r.revenue) };
      });
    return {
      subtitle: p.from === p.to ? long(p.from) : `${short(p.from)} to ${short(p.to)}`,
      sections: [
        { title: "Summary", columns: [{ key: "code", label: "Tax Code" }, { key: "name", label: "Description" }, { key: "rate", label: "Rate" }, { key: "taxable", label: "Taxable Revenue", type: "money" },
            { key: "tax", label: "Posted", type: "money" }, { key: "expired", label: "Expired", type: "money" }, { key: "exempted", label: "Exempted", type: "money" }, { key: "exempt", label: "Exempted Revenue", type: "money" }, { key: "exemptNights", label: "Exempt Nights", type: "int" }],
          rows, totals: { name: "Total", tax: sum(rows, "tax"), expired: 0, exempted: sum(rows, "exempted") }, empty: "No tax in this period." },
        { title: "Tax Exempt Reason Code Summary", columns: [{ key: "reasonCode", label: "Tax Exempt Reason Code" }, { key: "description", label: "Description" }, { key: "stays", label: "Total", type: "int" }, { key: "revenue", label: "Exempted Revenue", type: "money" }],
          rows: reasons, totals: { reasonCode: "Total", stays: sum(reasons, "stays"), revenue: sum(reasons, "revenue") }, empty: "No tax-exempt stays." },
      ],
    };
  },
};

const expiringRates: Def = {
  id: "expiring-rates", title: "Expiring Rates Report", period: "now",
  description: "Guests whose stay or rate ends soon: extend them, or their rate changes on the date shown.",
  async run(db, pid, p) {
    const until = addDays(p.businessDate, p.days);
    const stays = await q(db, sql`
      select rr.id, r.confirmation_number as conf, ${guestName} as guest, rm.number as room, r.status, r.departure_date::text as departure, rp.code as plan, ${balanceOf} as balance
      from reservation_rooms rr join reservations r on r.id = rr.reservation_id and not r.is_test join rate_plans rp on rp.id = rr.rate_plan_id left join rooms rm on rm.id = rr.room_id
      where r.property_id = ${pid} and rr.state = 'active' and r.status in ('checked_in', 'confirmed') and rr.start_date <= ${until} and rr.end_date > ${p.businessDate}`);
    const nights = stays.length ? await q(db, sql`
      select nr.reservation_room_id as id, nr.stay_date::text as d, nr.amount_cents as c, coalesce(rp.code, '') as code
      from reservation_nightly_rates nr left join rate_plans rp on rp.id = nr.rate_plan_id
      where nr.reservation_room_id in (${sql.join(stays.map((x: any) => sql`${x.id}`), sql`, `)}) and nr.stay_date >= ${p.businessDate} and nr.stay_date <= ${until} order by nr.stay_date`) : [];
    const rows: Record<string, unknown>[] = [];
    for (const st of stays) {
      const mine = nights.filter((x: any) => x.id === st.id);
      const first = mine[0];
      const change = first && mine.find((x: any) => x.c !== first.c || (x.code || st.plan) !== (first.code || st.plan));
      const ends = st.departure <= until;
      if (!change && !ends) continue;
      rows.push({
        room: st.room ?? "—", guest: st.guest, conf: st.conf, status: st.status === "checked_in" ? "In house" : "Arriving",
        rateCode: first?.code || st.plan, rate: first ? n(first.c) : null,
        what: change ? "Rate changes" : "Stay ends", when: short(change ? change.d : st.departure),
        next: change ? `${change.code || st.plan} $${(n(change.c) / 100).toFixed(2)}` : "Extend or check out", balance: n(st.balance), sort: change ? change.d : st.departure,
      });
    }
    rows.sort((a, b) => String(a.sort).localeCompare(String(b.sort)));
    return {
      subtitle: `Next ${p.days} days from ${short(p.businessDate)}`,
      sections: [{ columns: [...RES_COLS, { key: "status", label: "Status" }, { key: "rateCode", label: "Rate code" }, { key: "rate", label: "Rate now", type: "money" }, { key: "what", label: "What happens" }, { key: "when", label: "On" }, { key: "next", label: "Then" }, { key: "balance", label: "Balance", type: "money" }],
        rows: rows.map(({ sort: _, ...r }) => r), empty: "No rates or stays end in this period." }],
    };
  },
};

const OVERRIDES: Record<string, string> = {
  "reservation.rates_changed": "Rates changed on a reservation", "reservation.rate_changed": "Nightly rate typed in", "reservation.tax_exempt_changed": "Tax exempt changed",
  "folio.entry_adjusted": "Folio charge adjusted", "folio.entry_reversed": "Folio charge voided", "folio.transferred": "Folio transfer",
  "payment.voided": "Payment voided", "payment.refunded": "Payment refunded", "deposit.returned": "Deposit returned",
  "reservation.reinstated": "Reservation reinstated", "reservation.check_in_undone": "Check-in undone",
  "rates.daily_changed": "Rate calendar changed", "rates.restrictions_changed": "Restrictions changed", "rate_plan.prices_changed": "Rate code prices changed",
  "settings.property_updated": "Hotel settings changed", "role.permissions_changed": "Permissions changed", "user.updated": "Staff account changed",
};

const systemOverrides: Def = {
  id: "system-overrides", title: "System Overrides", period: "range",
  description: "Manager decisions that went around the normal rules: rate overrides, voids, tax exemptions, dirty-room check-ins, reinstatements, settings changes.",
  async run(db, pid, p) {
    const { start, end } = await rangeWindow(db, pid, p);
    const logs = await q(db, sql`
      select a.action, a.subject_type, a.subject_id, a.after, a.created_at, coalesce(u.display_name, a.actor_system, 'System') as by,
        r.confirmation_number as conf, (select g.last_name || ', ' || g.first_name from guests g where g.id = r.primary_guest_id) as guest
      from audit_log a left join users u on u.id = a.actor_user_id
      left join reservations r on a.subject_type = 'reservation' and r.id::text = a.subject_id
      where a.property_id = ${pid} and a.created_at > ${start} and a.created_at <= ${end}
        and a.action in (${sql.join(Object.keys(OVERRIDES).map((k) => sql`${k}`), sql`, `)}) order by a.created_at`);
    const dirty = await q(db, sql`
      select e.created_at, e.details, r.confirmation_number as conf, (select g.last_name || ', ' || g.first_name from guests g where g.id = r.primary_guest_id) as guest,
        coalesce(u.display_name, 'System') as by
      from reservation_events e join reservations r on r.id = e.reservation_id and not r.is_test left join users u on u.id = e.actor_user_id
      where r.property_id = ${pid} and e.event_type = 'checked_in' and (e.details->>'allowDirty')::boolean and e.created_at > ${start} and e.created_at <= ${end}`);
    const detail = (a: any) => {
      const x = a.after ?? {};
      const keep = Object.entries(x).filter(([k, v]) => v != null && v !== "" && !["confirmationNumber", "idempotencyKey"].includes(k)).slice(0, 5);
      return keep.map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v).slice(0, 60) : String(v).slice(0, 60)}`).join(" · ");
    };
    const rows = [
      ...logs.map((a: any) => ({ at: clock(a.created_at, p.timezone), what: OVERRIDES[a.action] ?? a.action, guest: a.guest ?? "", conf: a.conf ?? "", details: detail(a), by: a.by, t: new Date(a.created_at).getTime() })),
      ...dirty.map((e: any) => ({ at: clock(e.created_at, p.timezone), what: "Checked in to a room that wasn't clean", guest: e.guest, conf: e.conf, details: e.details?.room ? `room: ${e.details.room}` : "", by: e.by, t: new Date(e.created_at).getTime() })),
    ].sort((a, b) => a.t - b.t).map(({ t: _, ...r }) => r);
    return {
      subtitle: span(p),
      sections: [{ columns: [{ key: "at", label: "When" }, { key: "what", label: "Override" }, { key: "guest", label: "Guest" }, { key: "conf", label: "Confirmation" }, { key: "details", label: "Details" }, { key: "by", label: "By" }],
        rows, empty: "No overrides." }],
    };
  },
};

const cardCols: Col[] = [...RES_COLS, { key: "card", label: "Card" }, { key: "type", label: "Type" }, { key: "amount", label: "Amount", type: "money" }, { key: "reference", label: "Auth · reference" }, { key: "batch", label: "Batch" }, { key: "by", label: "By" }, { key: "at", label: "When" }];
const cardQuery = (pid: string, where: ReturnType<typeof sql>) => sql`
  select pt.type, pt.amount_cents, pt.created_at, pt.auth_code, pt.processor_reference, pt.card_brand as brand, pt.card_last4 as last4, pt.purpose, pt.reason, pt.mode,
    sb.processor_batch_id as batch, coalesce(u.display_name, 'System') as by,
    r.confirmation_number as conf, ${guestName} as guest, ${roomNo} as room, r.status as res_status, pt.business_date::text as bdate, pt.id,
    (select max(pp.created_at) from payment_transactions pp where pp.id = pt.parent_transaction_id) as parent_at
  from payment_transactions pt
  left join settlement_batches sb on sb.id = pt.settlement_batch_id
  left join users u on u.id = pt.created_by
  left join folios f on f.id = pt.folio_id
  left join reservations r on r.id = coalesce(f.reservation_id, (select sd.reservation_id from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id where dt.payment_transaction_id = pt.id or dt.payment_transaction_id = pt.parent_transaction_id limit 1))
  where pt.property_id = ${pid} and pt.method = 'card' and ${where} order by pt.created_at`;

const cardCapture: Def = {
  id: "cc-capture", title: "Credit Card Capture Report", period: "range",
  description: "Card money actually charged (sales and captures) and refunds for the dates picked, by card brand, as sent in the settlement batch.",
  async run(db, pid, p) {
    const rows = (await q(db, cardQuery(pid, sql`pt.business_date between ${p.from} and ${p.to} and pt.status = 'approved' and pt.type in ('sale', 'capture', 'refund')`))).map((r: any) => ({
      room: r.room ?? "—", guest: r.guest ?? "", conf: r.conf ?? "", card: `${r.brand ?? ""} ${r.last4 ?? ""}`.trim(),
      type: `${r.type === "refund" ? "Refund" : r.type === "capture" ? "Capture" : "Sale"}${r.purpose === "deposit" ? " (deposit)" : ""}`,
      amount: r.type === "refund" ? -n(r.amount_cents) : n(r.amount_cents), reference: [r.auth_code, r.processor_reference].filter(Boolean).join(" · "), batch: r.batch ? md(String(r.batch).replace(/^SIM-BATCH-/, "")) || String(r.batch) : "Not yet", by: r.by, at: clock(r.created_at, p.timezone), brand: r.brand ?? "Card",
    }));
    const byBrand = new Map<string, { brand: string; count: number; amount: number }>();
    for (const r of rows) {
      const b = byBrand.get(r.brand) ?? { brand: r.brand, count: 0, amount: 0 };
      b.count++; b.amount += r.amount;
      byBrand.set(r.brand, b);
    }
    const brands = [...byBrand.values()];
    return {
      subtitle: span(p),
      notes: ["Card processing (Shift4) is simulated until the Shift4 credentials arrive."],
      sections: [
        { title: "By card brand", columns: [{ key: "brand", label: "Card" }, { key: "count", label: "Transactions", type: "int" }, { key: "amount", label: "Amount", type: "money" }], rows: brands, totals: totalsOf(brands, ["count", "amount"], { brand: "Total" }), empty: "No card charges." },
        { title: "Transactions", columns: cardCols, rows: rows.map(({ brand: _, ...r }) => r), totals: totalsOf(rows, ["amount"], { guest: count(rows.length, "transaction") }), empty: "No card charges." },
      ],
    };
  },
};

const authRelease: Def = {
  id: "auth-release", title: "EOD CC Auth Release Report", period: "range",
  description: "Card holds (authorizations) released in the dates picked, so the guest's money is freed.",
  async run(db, pid, p) {
    const rows = (await q(db, cardQuery(pid, sql`pt.business_date between ${p.from} and ${p.to} and pt.status = 'approved' and pt.type = 'void'
        and exists (select 1 from payment_transactions pa where pa.id = pt.parent_transaction_id and pa.type in ('authorization', 'incremental_authorization'))`))).map((r: any) => ({
      room: r.room ?? "—", guest: r.guest ?? "", conf: r.conf ?? "", card: `${r.brand ?? ""} ${r.last4 ?? ""}`.trim(), for: r.purpose === "deposit" ? "Deposit hold" : "Folio hold",
      amount: n(r.amount_cents), heldSince: r.parent_at ? clock(r.parent_at, p.timezone) : "", reason: r.reason ?? "", by: r.by, at: clock(r.created_at, p.timezone),
    }));
    return {
      subtitle: span(p),
      sections: [{ columns: [...RES_COLS, { key: "card", label: "Card" }, { key: "for", label: "For" }, { key: "amount", label: "Released", type: "money" }, { key: "heldSince", label: "Held since" }, { key: "reason", label: "Reason" }, { key: "by", label: "By" }, { key: "at", label: "Released at" }],
        rows, totals: totalsOf(rows, ["amount"], { guest: count(rows.length, "hold") }), empty: "No card holds were released." }],
    };
  },
};

const openAuth: Def = {
  id: "open-auth", title: "Open Authorization Report", period: "now",
  description: "Card holds still open. Holds on guests who already left or cancelled should be released.",
  async run(db, pid, p) {
    const rows = (await q(db, cardQuery(pid, sql`pt.status = 'approved' and pt.type in ('authorization', 'incremental_authorization')
        and not exists (select 1 from payment_transactions c where c.parent_transaction_id = pt.id and c.status = 'approved' and c.type in ('void', 'capture'))`))).map((r: any) => {
      const age = nightsBetween(r.bdate, p.businessDate).length;
      const gone = ["checked_out", "cancelled", "no_show"].includes(r.res_status);
      return {
        room: r.room ?? "—", guest: r.guest ?? "", conf: r.conf ?? "", status: r.res_status ? String(r.res_status).replace("_", " ") : "", card: `${r.brand ?? ""} ${r.last4 ?? ""}`.trim(),
        for: r.purpose === "deposit" ? "Deposit hold" : "Folio hold", amount: n(r.amount_cents), auth: r.auth_code ?? "", since: short(r.bdate), age, action: gone ? "Release: guest has left" : age > 25 ? "Card holds expire ~30 days" : "",
      };
    });
    return {
      subtitle: "Right now",
      sections: [{ columns: [...RES_COLS, { key: "status", label: "Stay" }, { key: "card", label: "Card" }, { key: "for", label: "For" }, { key: "amount", label: "Held", type: "money" }, { key: "auth", label: "Auth code" }, { key: "since", label: "Since" }, { key: "age", label: "Days", type: "int" }, { key: "action", label: "Action" }],
        rows, totals: totalsOf(rows, ["amount"], { guest: count(rows.length, "hold") }), empty: "No open card holds." }],
    };
  },
};

/** In classic order. */
export const AUDIT_REPORTS: Def[] = [
  dailyActivity, departmentAuditReport, departmentAuditTax, transactionTotals, ledgerBalance, depositsDue, roomRateAudit, roomRateVariance, taxExempt,
  managersReport, creditLimit, voided, noHost, balancePayment, taxReport, expiringRates, systemOverrides, cardCapture, authRelease, openAuth,
];

export async function runAuditReport(db: Db, pid: string, id: string, p: Params): Promise<ReportOut> {
  const def = AUDIT_REPORTS.find((d) => d.id === id);
  if (!def) throw new HttpError(404, "Unknown report");
  const out = await def.run(db, pid, p);
  return { id: def.id, title: def.title, ...out };
}

// ---------------------------------------------------------------- CSV and print

const money = (c: number) => (c < 0 ? `($${(-c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})` : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export function cellText(v: unknown, type: ColType = "text") {
  if (v == null || v === "") return "";
  if (type === "money") return money(n(v));
  if (type === "int") return n(v).toLocaleString("en-US");
  if (type === "pct") return typeof v === "number" ? v.toFixed(2) : String(v);
  if (type === "bool") return v ? "Yes" : "";
  return String(v);
}

/** Hotel, dates and time zone that go on every exported row (classic layout). */
export type CsvMeta = { hotel: string; businessDate: string; timezone: string; printedAt?: Date };

/** Section heading on each row, e.g. "Acct Department:" like the classic PMS exports. */
const SECTION_CAPTION: Record<string, string> = {
  "department-audit": "Acct Department:", "department-audit-tax": "Acct Department:", "ledger-balance": "Ledger:", "transaction-totals": "Transaction Type:", managers: "Section:", deposits: "Deposits:",
};

/**
 * CSV laid out like the classic PMS exports the hotel is used to: one flat row per
 * line, and every row repeats the hotel name, "Business Date:", the long
 * business date, "Printed Date:" and when it was printed, then the report and
 * section, the column captions, the values and the section totals. Money is
 * "$1,253.22" and negatives "($20.00)", as on the printed reports.
 */
export function reportCsv(r: ReportOut, meta?: CsvMeta) {
  const esc = (v: unknown) => { const x = String(v ?? ""); const safe = /^[=+\-@]/.test(x) && !/^-?\d/.test(x) && !/^\(\$/.test(x) ? `'${x}` : x; return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  const val = (v: unknown, t?: ColType) => (t === "bool" ? (v ? "Y" : "N") : cellText(v, t));
  const tz = meta?.timezone ?? "America/Chicago";
  const printed = meta?.printedAt ?? new Date();
  const printedText = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }).format(printed).replace(" at ", " ");
  const bd = meta?.businessDate && /^\d{4}-\d{2}-\d{2}$/.test(meta.businessDate) ? long(meta.businessDate) : (meta?.businessDate ?? "");
  // Every section's columns, by caption, in order of first use.
  const labels: string[] = [];
  for (const sct of r.sections) for (const c of sct.columns) if (!labels.includes(c.label)) labels.push(c.label);
  const moneyTotals: string[] = [];
  for (const sct of r.sections) for (const c of sct.columns) if (sct.totals && sct.totals[c.key] != null && sct.totals[c.key] !== "" && c.type && c.type !== "text" && !moneyTotals.includes(c.label)) moneyTotals.push(c.label);
  const caption = SECTION_CAPTION[r.id] ?? "Section:";
  const head = ["HotelName", "BusinessDateCaption", "BusinessDateVal", "PrintedCaption", "PrintedValue", "ReportTitle", "ReportPeriod", "SectionCaption", "SectionValue",
    ...labels.map((l) => `${l} Caption`), ...labels, "TotalsCaption", ...moneyTotals.map((l) => `Total ${l}`), "Note"];
  const lines: string[] = [head.map(esc).join(",")];
  const base = [meta?.hotel ?? "", "Business Date:", bd, "Printed Date:", printedText, r.title, r.subtitle];
  for (const sct of r.sections) {
    const byLabel = new Map(sct.columns.map((c) => [c.label, c]));
    const sectionValue = (sct.title ?? "").replace(/ · /g, " - ");
    const captions = labels.map((l) => (byLabel.has(l) ? l : ""));
    const totals = moneyTotals.map((l) => { const c = byLabel.get(l); return c && sct.totals ? val(sct.totals[c.key], c.type) : ""; });
    const tail = [sct.totals ? "Totals" : "", ...totals];
    if (!sct.rows.length) { lines.push([...base, sct.title ? caption : "", sectionValue, ...captions, ...labels.map(() => ""), ...tail, sct.empty ?? "Nothing to show."].map(esc).join(",")); continue; }
    for (const row of sct.rows) {
      const values = labels.map((l) => { const c = byLabel.get(l); return c ? val(row[c.key], c.type) : ""; });
      lines.push([...base, sct.title ? caption : "", sectionValue, ...captions, ...values, ...tail, ""].map(esc).join(","));
    }
  }
  return "\uFEFF" + lines.join("\r\n");
}

/** Simple lists (Reports page) exported the same classic way. */
export function listCsv(title: string, subtitle: string, rows: Record<string, unknown>[], columns: [key: string, label: string][], meta?: CsvMeta) {
  return reportCsv({ id: "list", title, subtitle, sections: [{ columns: columns.map(([key, label]) => ({ key, label })), rows }] }, meta);
}

export function reportHtml(r: ReportOut, hotel: string) {
  const e = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const right = (t?: ColType) => t && t !== "text" && t !== "bool";
  const cap = r.id.startsWith("department-audit") ? "Acct Department: " : "";
  // Archived Managers Reports were saved before the flag existed.
  const one = r.onePage ?? r.id === "managers";
  const table = (sct: Section) => `
    ${sct.title ? `<h2>${sct.title === "Recap" ? "" : cap}${e(sct.title)}</h2>` : ""}${sct.note ? `<p class="note">${e(sct.note)}</p>` : ""}
    ${!sct.rows.length ? `<p class="empty">${e(sct.empty ?? "Nothing to show.")}</p>` : `<table><thead><tr>${sct.columns.map((c) => `<th class="${right(c.type) ? "r" : ""}">${e(c.label)}</th>`).join("")}</tr></thead>
    <tbody>${sct.rows.map((row) => `<tr>${sct.columns.map((c) => `<td class="${right(c.type) ? "r" : ""}${c.type === "money" && n(row[c.key]) < 0 ? " neg" : ""}">${e(cellText(row[c.key], c.type))}</td>`).join("")}</tr>`).join("")}</tbody>
    ${sct.totals ? `<tfoot><tr>${sct.columns.map((c) => `<td class="${right(c.type) ? "r" : ""}">${e(cellText(sct.totals![c.key], c.type))}</td>`).join("")}</tr></tfoot>` : ""}</table>`}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${e(r.title)} · ${e(r.subtitle)}</title><style>
    body{font:12px Inter,Segoe UI,Arial,sans-serif;color:#111827;margin:24px}h1{font-size:20px;margin:0}h2{font-size:14px;margin:22px 0 6px}
    .sub{color:#6b7280;margin:2px 0 12px}.note,.empty{color:#6b7280;margin:4px 0}table{border-collapse:collapse;width:100%}
    th{background:#f9fafb;color:#6b7280;font-weight:600;text-align:left;padding:5px 7px;border-bottom:1px solid #e5e7eb}
    td{padding:4px 7px;border-bottom:1px solid #e5e7eb;vertical-align:top}.r{text-align:right;white-space:nowrap}.neg{color:#dc2626}
    tfoot td{font-weight:700;border-top:2px solid #111827;border-bottom:0}@media print{body{margin:10mm}h2{break-after:avoid}tr{break-inside:avoid}}
    ${one ? `body.one{font-size:9.5px;margin:12px}body.one h1{font-size:16px}body.one h2{font-size:11px;margin:9px 0 2px}body.one .sub{margin:1px 0 4px}body.one .note{margin:2px 0}
    body.one th,body.one td{padding:1.5px 6px}body.one th{font-size:9px}@page{size:letter portrait;margin:8mm}@media print{body.one{margin:0}}` : ""}
  </style></head><body class="${one ? "one" : ""}"><div class="sub">${e(hotel)}</div><h1>${e(r.title)}</h1><div class="sub">${e(r.subtitle)} · printed ${e(new Date().toLocaleString("en-US"))}</div>
  ${(r.notes ?? []).map((x) => `<p class="note">${e(x)}</p>`).join("")}${r.sections.map(table).join("")}</body></html>`;
}
