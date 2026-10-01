/**
 * Night Audit Report (what the hotel gets by email after Close day), laid
 * out like the classic "Managers Report" + "Department Audit Report":
 *  1. Managers report: revenue, payments, room inventory, guest activity and
 *     statistics for Today / Period to date / Year to date, and the same
 *     three for last year.
 *  2. Seven-day forecast from the reservations on the books.
 *  3. Department audit: every posting of the day, grouped by department
 *     (payment type, tax, room, fee…), and a recap with ledger effects.
 * Everything comes from the posted ledger, so it always matches the folios.
 */
import { eq, sql } from "drizzle-orm";
import { adminFromProperty, fiscalYearStart } from "./adminSettings.js";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { addDays, nightsBetween } from "./dates.js";

const n = (v: unknown) => Number(v ?? 0);
const rowsOf = (res: any): any[] => (Array.isArray(res) ? res : res.rows);
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 10000) / 100 : 0);
const div = (a: number, b: number) => (b ? Math.round(a / b) : 0);

/** Same day last year (29 Feb → 28 Feb). */
export function lastYear(d: string) {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return `${y - 1}-${String(m).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
}

export type Metrics = Awaited<ReturnType<typeof metrics>>;

/** All managers-report figures for the closed days from..to (inclusive). */
async function metrics(db: Db, pid: string, from: string, to: string, activeRooms: number) {
  const [rev] = rowsOf(await db.execute(sql`
    select
      coalesce(sum(e.amount_cents) filter (where tc.category = 'room'), 0)::bigint as room_net,
      coalesce(sum(e.amount_cents) filter (where tc.category = 'room' and e.kind = 'room'), 0)::bigint as room_gross,
      coalesce(sum(e.amount_cents) filter (where tc.category = 'fee'), 0)::bigint as other_net,
      coalesce(sum(e.amount_cents) filter (where tc.category = 'fee' and e.kind in ('fee', 'incidental')), 0)::bigint as other_gross,
      coalesce(sum(e.amount_cents) filter (where tc.category = 'tax'), 0)::bigint as tax_net,
      coalesce(sum(e.amount_cents) filter (where e.kind in ('reversal', 'adjustment') and tc.category in ('room', 'fee', 'tax')), 0)::bigint as adjustments
    from folio_entries e
    left join transaction_codes tc on tc.property_id = e.property_id and tc.code = e.transaction_code
    where e.property_id = ${pid} and e.business_date between ${from} and ${to}`));

  const signed = sql`case when p.type in ('refund', 'void') then -p.amount_cents else p.amount_cents end`;
  const [pay] = rowsOf(await db.execute(sql`
    select
      coalesce(sum(${signed}) filter (where p.method = 'cash'), 0)::bigint as cash,
      coalesce(sum(${signed}) filter (where p.method = 'card'), 0)::bigint as card,
      coalesce(sum(${signed}) filter (where p.method = 'check'), 0)::bigint as checks,
      coalesce(sum(p.amount_cents) filter (where p.method = 'cash' and p.type = 'refund'), 0)::bigint as paid_out
    from payment_transactions p
    where p.property_id = ${pid} and p.business_date between ${from} and ${to} and p.status = 'approved'
      and p.type <> 'authorization' and not (p.purpose = 'deposit' and p.type = 'void')`));

  const [ooo] = rowsOf(await db.execute(sql`
    select coalesce(sum(greatest(0, least(b.end_date, ${to}::date + 1) - greatest(b.start_date, ${from}::date))), 0)::int as nights
    from room_blocks b join rooms r on r.id = b.room_id
    where r.property_id = ${pid} and r.is_active and b.start_date <= ${to} and b.end_date > ${from}`));

  // One row per room night sold (room charge posted and not reversed).
  const [occ] = rowsOf(await db.execute(sql`
    with nights as (
      select e.amount_cents, r.arrival_date, r.departure_date, r.adults, r.children, r.children_under, r.group_block_id
      from folio_entries e
      join folios f on f.id = e.folio_id
      join reservations r on r.id = f.reservation_id
      where e.property_id = ${pid} and e.transaction_code = 'RM' and e.kind = 'room' and e.stay_date between ${from} and ${to}
        and not exists (select 1 from folio_entries x where x.reverses_entry_id = e.id and x.kind = 'reversal'))
    select count(*)::int as sold,
      count(*) filter (where amount_cents = 0)::int as comps,
      count(*) filter (where group_block_id is not null)::int as group_rooms,
      coalesce(avg(departure_date - arrival_date), 0)::float as avg_los,
      count(*) filter (where departure_date - arrival_date >= 7)::int as seven_plus,
      coalesce(sum(adults), 0)::int as adults, coalesce(sum(children), 0)::int as children, coalesce(sum(children_under), 0)::int as children_under
    from nights`));

  const [act] = rowsOf(await db.execute(sql`
    select
      count(*) filter (where arrival_date between ${from} and ${to} and status in ('checked_in', 'checked_out'))::int as arrivals,
      count(*) filter (where arrival_date between ${from} and ${to} and status in ('checked_in', 'checked_out') and channel = 'walk_in')::int as walk_ins,
      count(*) filter (where arrival_date between ${from} and ${to} and status in ('checked_in', 'checked_out') and group_block_id is not null)::int as group_arrivals,
      count(*) filter (where departure_date between ${from} and ${to} and status = 'checked_out')::int as departures,
      count(*) filter (where departure_date between ${from} and ${to} and status = 'checked_out' and group_block_id is not null)::int as group_departures,
      count(*) filter (where arrival_date between ${from} and ${to} and status = 'no_show')::int as no_shows
    from reservations where property_id = ${pid} and not is_test`));

  const days = nightsBetween(from, to).length + 1;
  const totalRooms = activeRooms * days;
  const outOfOrder = n(ooo?.nights);
  const sold = n(occ?.sold), comps = n(occ?.comps);
  const roomNet = n(rev?.room_net), roomGross = n(rev?.room_gross);
  const otherNet = n(rev?.other_net), otherGross = n(rev?.other_gross);
  const adr = div(roomNet, sold - comps), revpar = div(roomNet, totalRooms);
  return {
    revenue: {
      roomNet, roomGross, roomAdjust: roomNet - roomGross,
      otherNet, otherGross, otherAdjust: otherNet - otherGross,
      totalNet: roomNet + otherNet, taxNet: n(rev?.tax_net), adjustments: n(rev?.adjustments),
    },
    payments: {
      cash: n(pay?.cash), card: n(pay?.card), check: n(pay?.checks), paidOut: n(pay?.paid_out),
      total: n(pay?.cash) + n(pay?.card) + n(pay?.checks),
    },
    rooms: {
      total: totalRooms, occupied: sold, vacant: Math.max(0, totalRooms - sold - outOfOrder), groupOccupied: n(occ?.group_rooms),
      outOfOrder, dayUse: 0, groupNotPickedUp: 0,
    },
    activity: {
      arrivals: n(act?.arrivals), walkIns: n(act?.walk_ins), groupArrivals: n(act?.group_arrivals),
      departures: n(act?.departures), groupDepartures: n(act?.group_departures), comps, noShows: n(act?.no_shows),
      averageLos: Math.round(n(occ?.avg_los) * 100) / 100,
      adults: n(occ?.adults), children: n(occ?.children), childrenUnder: n(occ?.children_under),
    },
    stats: {
      roomsSold: sold,
      occupancy: pct(sold, totalRooms),
      occupancyWithoutOoo: pct(sold, totalRooms - outOfOrder),
      extendedStay: pct(n(occ?.seven_plus), sold),
      adrNet: adr, adrGross: div(roomGross, sold - comps), adrNetWithComps: div(roomNet, sold), adrGrossWithComps: div(roomGross, sold),
      revparNet: revpar, revparGross: div(roomGross, totalRooms),
      awrNet: adr * 7, revpawNet: revpar * 7,
    },
  };
}

/** Next 7 nights from the reservations on the books. */
async function forecast(db: Db, pid: string, date: string, activeRooms: number) {
  const start = addDays(date, 1), end = addDays(date, 8);
  const stays = rowsOf(await db.execute(sql`
    select rr.id, r.arrival_date::text as arrival, r.departure_date::text as departure, rr.start_date::text as s, rr.end_date::text as e
    from reservations r join reservation_rooms rr on rr.reservation_id = r.id and rr.state = 'active' and not r.is_test
    where r.property_id = ${pid} and r.status in ('confirmed', 'checked_in') and rr.start_date < ${end} and rr.end_date > ${start}`));
  const rates = stays.length ? rowsOf(await db.execute(sql`
    select nr.reservation_room_id as id, nr.stay_date::text as d, nr.amount_cents as c
    from reservation_nightly_rates nr
    where nr.reservation_room_id in (${sql.join(stays.map((x: any) => sql`${x.id}`), sql`, `)}) and nr.stay_date >= ${start} and nr.stay_date < ${end}`)) : [];
  const rate = new Map(rates.map((r: any) => [`${r.id}|${r.d}`, n(r.c)]));
  const deps = rowsOf(await db.execute(sql`
    select departure_date::text as d, count(*)::int as c from reservations
    where property_id = ${pid} and not is_test and status in ('confirmed', 'checked_in') and departure_date >= ${start} and departure_date < ${end}
    group by departure_date`));
  const depBy = new Map(deps.map((r: any) => [r.d, n(r.c)]));
  return nightsBetween(start, end).map((d) => {
    const here = stays.filter((x: any) => x.s <= d && x.e > d);
    const arrivals = stays.filter((x: any) => x.arrival === d).length;
    const revenue = here.reduce((a: number, x: any) => a + (rate.get(`${x.id}|${d}`) ?? 0), 0);
    const adr = div(revenue, here.length), revpar = div(revenue, activeRooms);
    return {
      date: d, arrivals, departures: depBy.get(d) ?? 0, stayOvers: here.length - arrivals, roomsSold: here.length,
      occupancy: pct(here.length, activeRooms), adr, revpar, awr: adr * 7, revpaw: revpar * 7,
    };
  });
}

const BRANDS: Record<string, string> = { VISA: "Visa", VI: "Visa", MC: "Mastercard", MASTERCARD: "Mastercard", MSTR: "Mastercard", AMEX: "American Express", AX: "American Express", DISC: "Discover", DISCOVER: "Discover", DS: "Discover" };
const moneyDept = (method: string | null, brand: string | null) =>
  method === "cash" ? "Cash" : method === "check" ? "Check" : brand ? BRANDS[brand.toUpperCase()] ?? brand : "Card";

export type DeptLine = {
  /** Business date, 9/23/2026. */
  date: string; folio: string | null; room: string | null; time: string; voucher: string; reference: string;
  gross: number; void: number; adjust: number; net: number; ledger: "Guest" | "Adv Dep" | "City"; agent: string;
  /** For the "with tax" version: Void/Adjust, whether tax applies, and the tax charged on this posting. */
  status: string; taxable: boolean; tax: number; total: number;
};
export type Department = {
  key: string; code: string; name: string; type: "Debit" | "Credit"; category: string; lines: DeptLine[];
  totals: { gross: number; void: number; adjust: number; net: number; postings: number; corrections: number; adjustments: number; guestLedger: number; depLedger: number; cityLedger: number; tax: number; total: number };
};
const emptyTotals = () => ({ gross: 0, void: 0, adjust: 0, net: 0, postings: 0, corrections: 0, adjustments: 0, guestLedger: 0, depLedger: 0, cityLedger: 0, tax: 0, total: 0 });
const mdy = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}/${d.slice(0, 4)}`;
type Sortable = DeptLine & { sort: string };
/** Room numbers in number order (104 before 1004), then date and time; no room last. */
const byRoom = (a: Sortable, b: Sortable) => {
  if (!a.room !== !b.room) return a.room ? -1 : 1;
  return (a.room ?? "").localeCompare(b.room ?? "", "en", { numeric: true }) || a.sort.localeCompare(b.sort);
};

/** Every posting of the business dates date..to, grouped like the classic Department Audit, sorted by room number. */
export async function departmentAudit(db: Db, pid: string, date: string, timezone: string, to = date) {
  const from = date;
  const time = (t: Date | string) => new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(new Date(t)).replace(",", "");
  const roomOf = sql`(select rm.number from reservation_rooms rr join rooms rm on rm.id = rr.room_id where rr.reservation_id = f.reservation_id and rr.room_id is not null order by (rr.state = 'active') desc, rr.start_date desc limit 1)`;
  const entries = rowsOf(await db.execute(sql`
    select e.kind, e.transaction_code as code, coalesce(tc.name, e.transaction_code) as name, coalesce(tc.category, 'other') as category,
      e.description, e.amount_cents as amount, e.created_at, e.business_date::text as bdate, f.folio_number as folio, f.reservation_id is null as city,
      coalesce(${roomOf}, case when f.reservation_id is null then f.label end) as room,
      coalesce(u.display_name, case e.posted_by_system when 'night_audit' then 'Night audit' else e.posted_by_system end, 'System') as agent,
      p.method, p.card_brand as brand, p.auth_code, p.reason as note,
      -- Tax on a room night is posted as its own entries (same folio, night and day); a void or adjustment matches the tax voided or adjusted with it.
      (case when tc.category = 'room' then (select coalesce(sum(t.amount_cents), 0) from folio_entries t
        left join folio_entries o on o.id = t.reverses_entry_id
        join transaction_codes ttc on ttc.property_id = t.property_id and ttc.code = t.transaction_code and ttc.category = 'tax'
        where t.folio_id = e.folio_id and t.business_date = e.business_date and coalesce(t.stay_date, o.stay_date) = coalesce(e.stay_date, eo.stay_date)
          and (case when e.kind in ('reversal', 'adjustment') then t.kind = e.kind else t.kind = 'tax' end)) else 0 end)::bigint as tax
    from folio_entries e
    join folios f on f.id = e.folio_id
    left join transaction_codes tc on tc.property_id = e.property_id and tc.code = e.transaction_code
    left join users u on u.id = e.posted_by
    left join payment_transactions p on p.id = e.payment_transaction_id
    left join folio_entries eo on eo.id = e.reverses_entry_id
    where e.property_id = ${pid} and e.business_date between ${from} and ${to}
    order by e.created_at, e.transaction_code`));
  const deposits = rowsOf(await db.execute(sql`
    select dt.kind, dt.amount_cents as amount, dt.created_at, dt.business_date::text as bdate, dt.reason, p.method, p.card_brand as brand, p.card_last4 as last4, p.auth_code,
      coalesce(u.display_name, 'System') as agent, f.folio_number as folio, ${roomOf} as room
    from deposit_transactions dt
    join security_deposits sd on sd.id = dt.security_deposit_id
    join payment_transactions p on p.id = dt.payment_transaction_id
    left join users u on u.id = dt.created_by
    left join lateral (select * from folios f0 where f0.reservation_id = sd.reservation_id order by f0.created_at limit 1) f on true
    where sd.property_id = ${pid} and dt.business_date between ${from} and ${to} and dt.kind in ('hold', 'return') and p.type in ('sale', 'cash', 'refund')
    order by dt.created_at`));

  const depts = new Map<string, Department>();
  const dept = (key: string, code: string, name: string, type: "Debit" | "Credit", category: string) => {
    let d = depts.get(key);
    if (!d) depts.set(key, d = { key, code, name, type, category, lines: [], totals: emptyTotals() });
    return d;
  };
  type Base = Pick<DeptLine, "date" | "folio" | "room" | "time" | "voucher" | "reference" | "ledger" | "agent"> & { sort: string };
  const add = (d: Department, line: Base, shown: number, kind: string, ledgers: { guest: number; dep: number; city: number }, tax = { taxable: false, cents: 0 }) => {
    const isVoid = kind === "reversal", isAdjust = kind === "adjustment";
    const l: Sortable = { ...line, gross: isVoid || isAdjust ? 0 : shown, void: isVoid ? shown : 0, adjust: isAdjust ? shown : 0, net: shown,
      status: isVoid ? "Void" : isAdjust ? "Adjust" : "", taxable: tax.taxable, tax: tax.cents, total: shown + tax.cents };
    d.lines.push(l);
    const t = d.totals;
    t.gross += l.gross; t.void += l.void; t.adjust += l.adjust; t.net += l.net; t.tax += l.tax; t.total += l.total;
    if (isVoid) t.corrections++; else if (isAdjust) t.adjustments++; else t.postings++;
    t.guestLedger += ledgers.guest; t.depLedger += ledgers.dep; t.cityLedger += ledgers.city;
  };

  for (const e of entries) {
    const amount = n(e.amount);
    const city = !!e.city;
    const base: Base = {
      date: mdy(e.bdate), folio: e.folio, room: e.room, time: time(e.created_at), voucher: (e.method === "card" ? e.auth_code : e.note) ?? "",
      reference: e.description, ledger: city ? "City" : "Guest", agent: e.agent, sort: `${e.bdate} ${new Date(e.created_at).toISOString()}`,
    };
    const led = (dep = 0) => ({ guest: city ? 0 : amount, dep, city: city ? amount : 0 });
    if (e.category === "payment") {
      const name = moneyDept(e.method ?? (e.code === "PMT-CASH" ? "cash" : e.code === "PMT-CHECK" ? "check" : "card"), e.brand);
      add(dept(`pay:${name}`, name.toUpperCase().slice(0, 6), name, "Credit", "payment"), base, -amount, e.kind, led());
    } else if (e.category === "deposit") {
      add(dept("dep-apply", e.code, "Deposit applied to folio", "Credit", "deposit"), base, -amount, e.kind, led(-amount));
    } else {
      add(dept(`code:${e.code}`, e.code, e.name, "Debit", e.category), base, amount, e.kind, led(), { taxable: e.category === "room", cents: n(e.tax) });
    }
  }
  for (const d of deposits) {
    const amount = n(d.amount);
    const name = moneyDept(d.method, d.brand);
    add(dept(`pay:${name}`, name.toUpperCase().slice(0, 6), name, "Credit", "payment"), {
      date: mdy(d.bdate), folio: d.folio, room: d.room, time: time(d.created_at), voucher: (d.method === "card" ? d.auth_code : null) ?? "",
      reference: d.kind === "return" ? `Deposit returned${d.reason ? ` · ${d.reason}` : ""}` : `Security deposit${d.last4 ? ` · ${d.brand ?? ""} ${d.last4}` : ""}`,
      ledger: "Adv Dep", agent: d.agent, sort: `${d.bdate} ${new Date(d.created_at).toISOString()}`,
    }, amount, "posting", { guest: 0, dep: -amount, city: 0 });
  }
  const list = [...depts.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "Credit" ? -1 : 1));
  for (const d of list) d.lines = (d.lines as Sortable[]).sort(byRoom).map(({ sort: _, ...l }) => l);
  const totals = list.reduce((a, d) => {
    for (const k of Object.keys(a) as (keyof typeof a)[]) a[k] += d.totals[k];
    return a;
  }, emptyTotals());
  return { departments: list, totals };
}

export type AuditReport = Awaited<ReturnType<typeof buildAuditReport>>;

export async function buildAuditReport(db: Db, propertyId: string, date: string) {
  const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, propertyId));
  const [rooms] = rowsOf(await db.execute(sql`select count(*)::int as c from rooms where property_id = ${propertyId} and is_active`));
  const activeRooms = n(rooms?.c);
  const ly = lastYear(date);
  const fy = adminFromProperty(prop!, "fiscal").yearStartMonth;
  const periods = {
    today: [date, date], ptd: [date.slice(0, 8) + "01", date], ytd: [fiscalYearStart(date, fy), date],
    lyToday: [ly, ly], lyPtd: [ly.slice(0, 8) + "01", ly], lyYtd: [fiscalYearStart(ly, fy), ly],
  } as const;
  const cols = {} as Record<keyof typeof periods, Metrics>;
  for (const [k, [from, to]] of Object.entries(periods) as [keyof typeof periods, readonly [string, string]][]) {
    cols[k] = await metrics(db, propertyId, from, to, activeRooms);
  }
  return {
    hotel: prop!.name, timezone: prop!.timezone, businessDate: date, generatedAt: new Date().toISOString(),
    columns: cols,
    forecast: await forecast(db, propertyId, date, activeRooms),
    departmentAudit: await departmentAudit(db, propertyId, date, prop!.timezone),
  };
}

// ---------------------------------------------------------------- Email / print layout

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const usd = (c: number) => (c < 0 ? `($${(-c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})` : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const num = (v: number) => v.toLocaleString("en-US");
const longDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const shortDay = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric", year: "2-digit", timeZone: "UTC" });

const C = { ink: "#111827", muted: "#6b7280", line: "#e5e7eb", soft: "#f9fafb", blue: "#2563eb", red: "#dc2626" };
const T = `border-collapse:collapse;width:100%;font-size:12px;color:${C.ink}`;
const TH = `text-align:right;padding:6px 8px;background:${C.soft};border-bottom:1px solid ${C.line};color:${C.muted};font-weight:600;white-space:nowrap`;
const TD = `text-align:right;padding:5px 8px;border-bottom:1px solid ${C.line};white-space:nowrap`;
const L = "text-align:left";
const money = (c: number) => `<span style="${c < 0 ? `color:${C.red}` : ""}">${usd(c)}</span>`;

/** Managers report rows: [section, label, value(metrics)]. */
const MANAGER_ROWS: [string, string, (m: Metrics) => string][] = [
  ["Revenue", "Room Revenue (Net)", (m) => money(m.revenue.roomNet)],
  ["Revenue", "Room Revenue (Gross)", (m) => money(m.revenue.roomGross)],
  ["Revenue", "Room Rev. Adjustments", (m) => money(m.revenue.roomAdjust)],
  ["Revenue", "Other Revenue (Net)", (m) => money(m.revenue.otherNet)],
  ["Revenue", "Other Revenue (Gross)", (m) => money(m.revenue.otherGross)],
  ["Revenue", "Other Rev. Adjustments", (m) => money(m.revenue.otherAdjust)],
  ["Revenue", "Total Net Revenue", (m) => `<b>${money(m.revenue.totalNet)}</b>`],
  ["Revenue", "Total Net Taxes", (m) => money(m.revenue.taxNet)],
  ["Revenue", "Total Net Adjustments", (m) => money(m.revenue.adjustments)],
  ["Payment", "Cash", (m) => money(m.payments.cash)],
  ["Payment", "Credit Cards Total", (m) => money(m.payments.card)],
  ["Payment", "Checks", (m) => money(m.payments.check)],
  ["Payment", "Paid Out", (m) => money(m.payments.paidOut)],
  ["Payment", "Total Payments", (m) => `<b>${money(m.payments.total)}</b>`],
  ["Room Inventory", "Total Rooms", (m) => num(m.rooms.total)],
  ["Room Inventory", "Vacant Rooms", (m) => num(m.rooms.vacant)],
  ["Room Inventory", "Total Occupied Rooms", (m) => num(m.rooms.occupied)],
  ["Room Inventory", "Group Rooms Occupied", (m) => num(m.rooms.groupOccupied)],
  ["Room Inventory", "Out of Order Rooms", (m) => num(m.rooms.outOfOrder)],
  ["Room Inventory", "Day Use Rooms", (m) => num(m.rooms.dayUse)],
  ["Guest Activity", "Arrivals", (m) => num(m.activity.arrivals)],
  ["Guest Activity", "Walk-In Arrivals", (m) => num(m.activity.walkIns)],
  ["Guest Activity", "Group Arrivals", (m) => num(m.activity.groupArrivals)],
  ["Guest Activity", "Departures", (m) => num(m.activity.departures)],
  ["Guest Activity", "Group Departures", (m) => num(m.activity.groupDepartures)],
  ["Guest Activity", "Comp Rooms", (m) => num(m.activity.comps)],
  ["Guest Activity", "No Show", (m) => num(m.activity.noShows)],
  ["Guest Activity", "Average LOS", (m) => m.activity.averageLos.toFixed(2)],
  ["Guest Activity", "Guest Count Ad | Ch | Under", (m) => `${num(m.activity.adults)} | ${num(m.activity.children)} | ${num(m.activity.childrenUnder)}`],
  ["Statistics", "Rooms Sold", (m) => num(m.stats.roomsSold)],
  ["Statistics", "Occupancy (%)", (m) => m.stats.occupancy.toFixed(2)],
  ["Statistics", "Occ (%) without OOO", (m) => m.stats.occupancyWithoutOoo.toFixed(2)],
  ["Statistics", "ESOC (% 7+)", (m) => m.stats.extendedStay.toFixed(2)],
  ["Statistics", "ADR (Net Room)", (m) => money(m.stats.adrNet)],
  ["Statistics", "ADR (Gross Room)", (m) => money(m.stats.adrGross)],
  ["Statistics", "ADR (Net w/Comps)", (m) => money(m.stats.adrNetWithComps)],
  ["Statistics", "ADR (Gross w/Comps)", (m) => money(m.stats.adrGrossWithComps)],
  ["Statistics", "RevPAR (Net Room)", (m) => money(m.stats.revparNet)],
  ["Statistics", "RevPAR (Gross Room)", (m) => money(m.stats.revparGross)],
  ["Statistics", "AWR (Net Room)", (m) => money(m.stats.awrNet)],
  ["Statistics", "RevPAW (Net Room)", (m) => money(m.stats.revpawNet)],
];
const COLS: [keyof AuditReport["columns"], string][] = [
  ["today", "Today"], ["ptd", "Period To Date"], ["ytd", "Year To Date"], ["lyToday", "Last Year Today"], ["lyPtd", "Last Year PTD"], ["lyYtd", "Last Year YTD"],
];

export function auditReportSubject(r: AuditReport) {
  const t = r.columns.today;
  return `${r.hotel} · Night audit ${r.businessDate} · Occ ${t.stats.occupancy.toFixed(1)}% · Rooms ${usd(t.revenue.roomNet)}`;
}

export function renderAuditReportHtml(r: AuditReport) {
  const t = r.columns.today;
  const kpi = (label: string, value: string) =>
    `<td style="padding:12px 14px;border:1px solid ${C.line};border-radius:10px;background:#fff;vertical-align:top"><div style="font-size:11px;color:${C.muted}">${label}</div><div style="font-size:20px;font-weight:700;margin-top:2px">${value}</div></td>`;
  const header = (title: string, sub: string) =>
    `<h2 style="font-size:16px;margin:28px 0 4px;color:${C.ink}">${title}</h2><div style="font-size:12px;color:${C.muted};margin-bottom:8px">${sub}</div>`;

  let section = "";
  const manager = MANAGER_ROWS.map(([sec, label, f]) => {
    const first = sec !== section; section = sec;
    return `<tr>${first ? `<td style="${TD};${L};font-weight:700;vertical-align:top;border-top:2px solid ${C.line}" rowspan="${MANAGER_ROWS.filter((x) => x[0] === sec).length}">${sec}</td>` : ""}<td style="${TD};${L}">${label}</td>${COLS.map(([k]) => `<td style="${TD}">${f(r.columns[k])}</td>`).join("")}</tr>`;
  }).join("");

  const fc = r.forecast.map((d) => `<tr><td style="${TD};${L}">${shortDay(d.date)}</td><td style="${TD}">${d.arrivals}</td><td style="${TD}">${d.departures}</td><td style="${TD}">${d.stayOvers}</td><td style="${TD}">${d.roomsSold}</td><td style="${TD}">${d.occupancy.toFixed(2)}</td><td style="${TD}">${usd(d.adr)}</td><td style="${TD}">${usd(d.revpar)}</td><td style="${TD}">${usd(d.awr)}</td><td style="${TD}">${usd(d.revpaw)}</td></tr>`).join("");

  const da = r.departmentAudit;
  const depts = da.departments.map((d) => `
    <tr><td colspan="11" style="padding:14px 8px 6px;font-weight:700;font-size:13px">${esc(d.name)} <span style="color:${C.muted};font-weight:500">· ${d.type}</span></td></tr>
    ${d.lines.map((l) => `<tr><td style="${TD};${L}">${esc(l.folio ?? "")}</td><td style="${TD};${L}">${esc(l.room ?? "")}</td><td style="${TD};${L}">${esc(l.time)}</td><td style="${TD};${L};white-space:normal">${esc(l.reference)}</td><td style="${TD}">${money(l.gross)}</td><td style="${TD}">${money(l.void)}</td><td style="${TD}">${money(l.adjust)}</td><td style="${TD}">${money(l.net)}</td><td style="${TD};${L}">${l.ledger}</td><td style="${TD};${L}">${esc(l.agent)}</td></tr>`).join("")}
    <tr><td colspan="4" style="${TD};${L};font-weight:700">Totals</td><td style="${TD};font-weight:700">${money(d.totals.gross)}</td><td style="${TD};font-weight:700">${money(d.totals.void)}</td><td style="${TD};font-weight:700">${money(d.totals.adjust)}</td><td style="${TD};font-weight:700">${money(d.totals.net)}</td><td style="${TD}" colspan="2"></td></tr>`).join("");
  const recap = da.departments.map((d) => `<tr><td style="${TD};${L}">${esc(d.code)}</td><td style="${TD};${L}">${d.type}</td><td style="${TD};${L}">${esc(d.name)}</td><td style="${TD}">${money(d.totals.gross)}</td><td style="${TD}">${money(d.totals.void)}</td><td style="${TD}">${money(d.totals.adjust)}</td><td style="${TD}">${money(d.totals.net)}</td><td style="${TD}">${d.totals.postings}</td><td style="${TD}">${d.totals.corrections}</td><td style="${TD}">${d.totals.adjustments}</td><td style="${TD}">${money(d.totals.guestLedger)}</td><td style="${TD}">${money(d.totals.depLedger)}</td></tr>`).join("");
  const rt = da.totals;

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(auditReportSubject(r))}</title></head>
<body style="margin:0;padding:0;background:#f6f8fb;font-family:Inter,Segoe UI,Arial,sans-serif;color:${C.ink}">
<div style="max-width:1100px;margin:0 auto;padding:24px 16px">
  <div style="background:#fff;border:1px solid ${C.line};border-radius:14px;padding:20px 22px">
    <div style="font-size:12px;color:${C.muted}">${esc(r.hotel)}</div>
    <h1 style="font-size:22px;margin:2px 0 2px">Night Audit Report</h1>
    <div style="font-size:13px;color:${C.muted}">Business date ${longDate(r.businessDate)} · printed ${new Date(r.generatedAt).toLocaleString("en-US", { timeZone: r.timezone, dateStyle: "long", timeStyle: "short" })}</div>
    <table role="presentation" style="border-collapse:separate;border-spacing:8px;width:100%;margin:14px -8px 0"><tr>
      ${kpi("Occupancy", `${t.stats.occupancy.toFixed(2)}%`)}${kpi("Room revenue", usd(t.revenue.roomNet))}${kpi("ADR", usd(t.stats.adrNet))}${kpi("RevPAR", usd(t.stats.revparNet))}${kpi("Payments", usd(t.payments.total))}
    </tr></table>

    ${header("Managers Report", "Day-Use & Comp rooms count as rooms sold · Out-of-order rooms are included in RevPAR")}
    <div style="overflow-x:auto"><table style="${T}"><thead><tr><th style="${TH};${L}"></th><th style="${TH};${L}"></th>${COLS.map(([, l]) => `<th style="${TH}">${l}</th>`).join("")}</tr></thead><tbody>${manager}</tbody></table></div>

    ${header("Forecast", "Next 7 nights from the reservations on the books")}
    <div style="overflow-x:auto"><table style="${T}"><thead><tr><th style="${TH};${L}">Night</th><th style="${TH}">Arrivals</th><th style="${TH}">Depart.</th><th style="${TH}">Stay Overs</th><th style="${TH}">Rooms Sold</th><th style="${TH}">Occupancy %</th><th style="${TH}">ADR</th><th style="${TH}">RevPAR</th><th style="${TH}">AWR</th><th style="${TH}">RevPAW</th></tr></thead><tbody>${fc}</tbody></table></div>

    ${header("Department Audit Report", `Every posting on ${longDate(r.businessDate)}, by department`)}
    ${da.departments.length ? `<div style="overflow-x:auto"><table style="${T}"><thead><tr><th style="${TH};${L}">Folio #</th><th style="${TH};${L}">Room</th><th style="${TH};${L}">Posted</th><th style="${TH};${L}">Reference</th><th style="${TH}">Gross</th><th style="${TH}">Void</th><th style="${TH}">Adjust</th><th style="${TH}">Net</th><th style="${TH};${L}">Ledger</th><th style="${TH};${L}">Agent</th></tr></thead><tbody>${depts}</tbody></table></div>` : `<div style="font-size:13px;color:${C.muted}">Nothing was posted.</div>`}

    ${header("Department Audit Recap", "Guest ledger: + charges, − payments · Dep ledger: − deposits taken, + deposits used or returned")}
    <div style="overflow-x:auto"><table style="${T}"><thead><tr><th style="${TH};${L}">Dept</th><th style="${TH};${L}">Type</th><th style="${TH};${L}">Description</th><th style="${TH}">Gross</th><th style="${TH}">Corrected</th><th style="${TH}">Adjusted</th><th style="${TH}">Net</th><th style="${TH}">Postings</th><th style="${TH}">Corrections</th><th style="${TH}">Adjustments</th><th style="${TH}">Guest Ledger</th><th style="${TH}">Dep Ledger</th></tr></thead>
    <tbody>${recap}<tr><td colspan="3" style="${TD};${L};font-weight:700;border-top:2px solid ${C.ink}">Totals</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${money(rt.gross)}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${money(rt.void)}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${money(rt.adjust)}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${money(rt.net)}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${rt.postings}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${rt.corrections}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${rt.adjustments}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${money(rt.guestLedger)}</td><td style="${TD};font-weight:700;border-top:2px solid ${C.ink}">${money(rt.depLedger)}</td></tr></tbody></table></div>
  </div>
  <div style="font-size:11px;color:${C.muted};text-align:center;margin-top:12px">Sent by OnePMS after Close day. Figures come from the posted folios.</div>
</div></body></html>`;
}

/** CSV attachments: the managers report and the department audit lines. */
export function auditReportCsvs(r: AuditReport) {
  const q = (v: unknown) => { const x = String(v ?? ""); const safe = /^[=+\-@]/.test(x) && !/^-?\d/.test(x) ? `'${x}` : x; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  const m = (c: number) => (c / 100).toFixed(2);
  const strip = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/^\((.*)\)$/, "-$1").replace(/[$,]/g, "");
  const manager = [["Section", "Item", ...COLS.map(([, l]) => l)], ...MANAGER_ROWS.map(([sec, label, f]) => [sec, label, ...COLS.map(([k]) => strip(f(r.columns[k])))])];
  const dept = [["Department", "Type", "Folio", "Room", "Posted", "Reference", "Gross", "Void", "Adjust", "Net", "Ledger", "Agent"],
    ...r.departmentAudit.departments.flatMap((d) => d.lines.map((l) => [d.name, d.type, l.folio, l.room, l.time, l.reference, m(l.gross), m(l.void), m(l.adjust), m(l.net), l.ledger, l.agent]))];
  const csv = (rows: unknown[][]) => "﻿" + rows.map((row) => row.map(q).join(",")).join("\r\n");
  return [
    { filename: `managers-report-${r.businessDate}.csv`, content: csv(manager) },
    { filename: `department-audit-${r.businessDate}.csv`, content: csv(dept) },
  ];
}
