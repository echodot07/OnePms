import { useMemo, useState, type ReactNode } from "react";
import { dollars } from "../api";
import { Loading, useLoad, useMe } from "../ui";
import { ReservationEditor } from "./ReservationEditor";

const STATUS: Record<string, { label: string; cls: string }> = {
  confirmed: { label: "Reserved", cls: "" },
  tentative: { label: "Tentative", cls: "" },
  checked_in: { label: "In-House", cls: "green" },
  checked_out: { label: "Checked Out", cls: "" },
  cancelled: { label: "Cancelled", cls: "red" },
  no_show: { label: "No-Show", cls: "orange" },
};

const shortDate = (d: string | null) => (d ? new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "numeric" }) : "");
const nightsOf = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
export const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
/** Link to Reservation Search with filters filled in. */
export const searchLink = (f: Record<string, string>) => `#/reservations/search?${new URLSearchParams(f).toString()}`;

/** #/reservations[/search?…] → search · #/reservations/new · #/reservations/walkin · #/reservations/<id> → full screen */
export function Reservations({ sub }: { sub: string | undefined }) {
  if (sub === "new" || sub === "walkin") return <ReservationEditor key={sub} id={null} walkIn={sub === "walkin"} />;
  if (sub && !sub.startsWith("search")) return <ReservationEditor key={sub} id={sub} walkIn={false} />;
  const query = sub?.includes("?") ? sub.slice(sub.indexOf("?") + 1) : null;
  return <ReservationSearch key={query ?? ""} query={query} />;
}

// ---------------------------------------------------------------- Search form
const EMPTY = {
  conf: "", confIn: "any", lastName: "", firstName: "", vip: "", arrivalFrom: "", arrivalTo: "", departureFrom: "", departureTo: "",
  payDueBy: "", holdType: "", paymentType: "", room: "", roomTypeId: "", status: "", folio: "", source: "", company: "", groupCode: "",
  ratePlanId: "", plate: "", taxExempt: "", guests: "all", limit: "150",
};
type Form = typeof EMPTY;

const load = (k: string, d: string) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const save = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

function ReservationSearch({ query }: { query: string | null }) {
  const { me, can } = useMe();
  const bd = me.businessDate;
  // No filters given: default to today's arrivals and in-house guests.
  const initial: Form = query
    ? { ...EMPTY, ...Object.fromEntries(new URLSearchParams(query)) }
    : { ...EMPTY, arrivalTo: bd, departureFrom: bd, status: "live" };
  const [f, setF] = useState<Form>(initial);
  const [openForm, setOpenForm] = useState(load("resSearch.open", "1") === "1");
  const [showCols, setShowCols] = useState(false);
  const opts = useLoad<any>("/reservation-search/options");
  const params = new URLSearchParams(Object.entries(initial).filter(([, v]) => v !== "" && v != null) as [string, string][]).toString();
  const { data, error, reload } = useLoad<{ businessDate: string; rows: any[]; more: boolean }>(`/reservation-search?${params}`);

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const run = () => {
    const clean = Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== "" && v !== (EMPTY as any)[k]));
    const next = searchLink({ ...clean, limit: f.limit, guests: f.guests });
    if (window.location.hash === next) reload(); else window.location.hash = next;
  };
  const quick = (q: Record<string, string>) => { window.location.hash = searchLink(q); };
  const toggleForm = () => { setOpenForm(!openForm); save("resSearch.open", openForm ? "0" : "1"); };

  const o = opts.data;
  const sel = (k: keyof Form, list: { v: string; l: string }[], blank = "") => (
    <select value={f[k]} onChange={set(k)}><option value="">{blank}</option>{list.map((x) => <option key={x.v} value={x.v}>{x.l}</option>)}</select>
  );
  const txt = (k: keyof Form, ph: string) => <input value={f[k]} onChange={set(k)} placeholder={ph} onKeyDown={(e) => e.key === "Enter" && run()} />;
  const dt = (k: keyof Form) => <input type="date" value={f[k]} onChange={set(k)} />;
  const cell = (label: string, el: ReactNode) => <div className="rs-field"><label>{label}</label>{el}</div>;

  return (
    <>
      <div className="panel rs-panel">
        <div className="rs-head">
          <button className="rs-toggle" onClick={toggleForm}>{openForm ? "⌄" : "›"} <b>Reservations Search</b></button>
          <span className="muted">ⓘ {data ? `${data.rows.length}${data.more ? "+" : ""} results` : "Searching…"}</span>
          <div className="rs-quick">
            <button className="btn sm" onClick={() => quick({ arrivalFrom: bd, arrivalTo: bd, status: "not_cancelled" })}>Arrivals today</button>
            <button className="btn sm" onClick={() => quick({ status: "checked_in" })}>In house</button>
            <button className="btn sm" onClick={() => quick({ departureFrom: bd, departureTo: bd, status: "not_cancelled" })}>Departures today</button>
            <button className="btn sm" onClick={() => quick({ arrivalFrom: addDays(bd, 1), status: "confirmed", sort: "arrival" })}>Upcoming</button>
            {can("reservation.create") && <>
              <a className="btn sm" href="#/reservations/walkin">🚶 Walk-in</a>
              <a className="btn sm primary" href="#/reservations/new">＋ New</a>
            </>}
          </div>
        </div>
        {openForm && (
          <form className="rs-form" onSubmit={(e) => { e.preventDefault(); run(); }}>
            <div className="rs-grid">
              {cell("Confirmation", <div className="rs-pair">{txt("conf", "Confirmation")}
                <select value={f.confIn} onChange={set("confIn")} title="Which number"><option value="any">Any</option><option value="onepms">OnePMS</option><option value="jonas">Jonas</option><option value="shr">SHR</option></select></div>)}
              {cell("Last Name", txt("lastName", "Last Name"))}
              {cell("First Name", txt("firstName", "First Name"))}
              {cell("Priority Level", sel("vip", (o?.vip ?? []).map((x: any) => ({ v: x.code, l: x.label }))))}
              {cell("Arrival Start", dt("arrivalFrom"))}
              {cell("Arrival End", dt("arrivalTo"))}
              {cell("Departure Start", dt("departureFrom"))}
              {cell("Departure End", dt("departureTo"))}
              {cell("Payment Due (on or before)", dt("payDueBy"))}
              {cell("Hold Type", sel("holdType", (o?.holdType ?? []).map((x: any) => ({ v: x.code, l: `${x.code} · ${x.label}` }))))}
              {cell("Payment Type", sel("paymentType", (o?.paymentType ?? []).map((x: any) => ({ v: x.code, l: `${x.code} · ${x.label}` }))))}
              {cell("Room", txt("room", "Room"))}
              {cell("Room Type", sel("roomTypeId", (o?.roomTypes ?? []).map((x: any) => ({ v: x.id, l: x.code }))))}
              {cell("Reservation Status", sel("status", [
                { v: "live", l: "Reserved + In-House" }, { v: "not_cancelled", l: "All but cancelled / no-show" },
                ...Object.entries(STATUS).filter(([k]) => k !== "tentative").map(([v, x]) => ({ v, l: x.label })),
              ], "Any"))}
              {cell("Folio #", txt("folio", "Folio # (OnePMS or Jonas)"))}
              {cell("Corporate Profile / Source", sel("source", (o?.source ?? []).map((x: any) => ({ v: x.code, l: x.label }))))}
              {cell("Company", txt("company", "Company name"))}
              {cell("Group Code", txt("groupCode", "Group Code"))}
              {cell("Rate Code", sel("ratePlanId", (o?.ratePlans ?? []).map((x: any) => ({ v: x.id, l: x.code }))))}
              {cell("License Plate #", txt("plate", "License Plate #"))}
              {cell("Tax Exempt", sel("taxExempt", [{ v: "yes", l: "Yes (past 30 nights)" }, { v: "no", l: "No" }]))}
            </div>
            <div className="rs-actions">
              <select value={f.guests} onChange={set("guests")}><option value="all">All Guests</option><option value="primary">Main guest only</option></select>
              <select value={f.limit} onChange={set("limit")}>{["50", "150", "500", "1000"].map((n) => <option key={n}>{n}</option>)}</select>
              <span>Results</span>
              <button className="btn rs-go" type="submit">Search</button>
              <button className="btn" type="button" onClick={() => setF({ ...EMPTY })}>Clear</button>
            </div>
          </form>
        )}
      </div>
      <Results data={data} error={error} reload={reload} showCols={showCols} setShowCols={setShowCols} opts={o} />
    </>
  );
}

// ---------------------------------------------------------------- Results grid
type Col = { key: string; label: string; show: boolean; val: (r: any) => string | number | null; cell?: (r: any) => ReactNode; right?: boolean };

function Results({ data, error, reload, showCols, setShowCols, opts }: { data: any; error: string | null; reload: () => void; showCols: boolean; setShowCols: (v: boolean) => void; opts: any }) {
  const sourceLabel = (c: string | null) => (c ? opts?.source?.find((x: any) => x.code === c)?.label ?? c : "");
  const COLS: Col[] = useMemo(() => [
    { key: "conf", label: "Confirmation", show: true, val: (r) => r.confirmationNumber,
      cell: (r) => <><b>{r.legacyConfirmation ? `PMS ${r.legacyConfirmation}` : r.confirmationNumber}</b>{r.crsConfirmation && <small className="muted" style={{ display: "block" }}>SHR {r.crsConfirmation}</small>}{r.legacyConfirmation && <small className="muted" style={{ display: "block" }}>{r.confirmationNumber}</small>}</> },
    { key: "last", label: "Last Name", show: true, val: (r) => r.lastName, cell: (r) => <>{r.lastName}{r.sharers && <small className="muted" style={{ display: "block" }}>+ {r.sharers}</small>}</> },
    { key: "first", label: "First Name", show: true, val: (r) => r.firstName },
    { key: "vip", label: "Priority", show: true, val: (r) => r.vip ?? "" },
    { key: "arr", label: "Arrival", show: true, val: (r) => r.arrivalDate, cell: (r) => shortDate(r.arrivalDate) },
    { key: "dep", label: "Departure", show: true, val: (r) => r.departureDate, cell: (r) => shortDate(r.departureDate) },
    { key: "nights", label: "Nights", show: false, val: (r) => nightsOf(r.arrivalDate, r.departureDate), right: true },
    { key: "due", label: "Pay Due", show: true, val: (r) => r.payDue ?? "", cell: (r) => shortDate(r.payDue) },
    { key: "hold", label: "Hold", show: true, val: (r) => r.holdType ?? "" },
    { key: "payby", label: "Pay By", show: true, val: (r) => r.paymentType ?? "" },
    { key: "room", label: "Room", show: true, val: (r) => r.roomNumber ?? "", cell: (r) => r.roomNumber ?? <span className="pill orange">None</span> },
    { key: "type", label: "Room Type", show: true, val: (r) => r.roomTypeCode ?? "" },
    { key: "status", label: "Status", show: true, val: (r) => STATUS[r.status]?.label ?? r.status, cell: (r) => <span className={`pill ${STATUS[r.status]?.cls ?? ""}`}>{STATUS[r.status]?.label ?? r.status}</span> },
    { key: "folio", label: "Folio #", show: true, val: (r) => r.jonasFolio ?? r.folioNumber ?? "", cell: (r) => <>{r.folioNumber}{r.jonasFolio && <small className="muted" style={{ display: "block" }}>Jonas {r.jonasFolio}</small>}</> },
    { key: "bal", label: "Balance", show: true, right: true, val: (r) => r.balanceCents, cell: (r) => <span className={r.balanceCents > 0 ? "amt-due" : r.balanceCents < 0 ? "amt-credit" : ""}>{dollars(r.balanceCents)}</span> },
    { key: "source", label: "Corporate Profile", show: true, val: (r) => sourceLabel(r.source) },
    { key: "company", label: "Company", show: false, val: (r) => r.company ?? "" },
    { key: "group", label: "Group Code", show: true, val: (r) => r.groupCode ?? "" },
    { key: "rate", label: "Rate", show: true, val: (r) => r.ratePlanCode ?? "", cell: (r) => <>{r.ratePlanCode}{r.rateCents != null && <small className="muted" style={{ display: "block" }}>{dollars(r.rateCents)}</small>}</> },
    { key: "plate", label: "License Plate #", show: true, val: (r) => r.licensePlate ?? "" },
    { key: "exempt", label: "Exempt", show: true, val: (r) => (r.taxExempt ? "TRUE" : "FALSE"), cell: (r) => (r.taxExempt ? <span className="pill green">Yes</span> : "") },
    { key: "guests", label: "Adults / Children", show: false, val: (r) => `${r.adults} / ${r.children}` },
  ], [opts]); // eslint-disable-line react-hooks/exhaustive-deps
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(load("resSearch.hidden", COLS.filter((c) => !c.show).map((c) => c.key).join(",")).split(",").filter(Boolean)));
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const cols = COLS.filter((c) => !hidden.has(c.key));
  const toggle = (k: string) => { const n = new Set(hidden); n.has(k) ? n.delete(k) : n.add(k); setHidden(n); save("resSearch.hidden", [...n].join(",")); };

  const rows = useMemo(() => {
    if (!data || !sort) return data?.rows ?? [];
    const c = COLS.find((x) => x.key === sort.key)!;
    return [...data.rows].sort((a, b) => {
      const x = c.val(a), y = c.val(b);
      return (typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""), undefined, { numeric: true })) * sort.dir;
    });
  }, [data, sort, COLS]);

  const exportCsv = () => {
    const safe = (v: unknown) => { const t = String(v ?? ""); const x = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t; return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
    const money = (c: Col, r: any) => (c.key === "bal" ? (r.balanceCents / 100).toFixed(2) : c.key === "rate" ? `${r.ratePlanCode ?? ""}${r.rateCents != null ? ` ${(r.rateCents / 100).toFixed(2)}` : ""}` : c.key === "conf" ? [r.confirmationNumber, r.legacyConfirmation && `PMS ${r.legacyConfirmation}`, r.crsConfirmation && `SHR ${r.crsConfirmation}`].filter(Boolean).join(" / ") : c.val(r));
    const csv = [cols.map((c) => safe(c.label)).join(","), ...rows.map((r: any) => cols.map((c) => safe(money(c, r))).join(","))].join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
    a.download = `reservations-${data?.businessDate ?? "export"}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="panel">
      <div className="rs-toolbar">
        <button className="btn sm" onClick={reload}>⟳ Reload</button>
        <button className={`btn sm ${showCols ? "primary" : ""}`} onClick={() => setShowCols(!showCols)}>▦ Search Options</button>
        <button className="btn sm" onClick={exportCsv} disabled={!rows.length}>↗ Export to Excel</button>
        {data?.more && <span className="pill orange">More results than shown. Raise "Results" or narrow the search.</span>}
      </div>
      {showCols && (
        <div className="rs-cols">{COLS.map((c) => <label key={c.key} className="check"><input type="checkbox" checked={!hidden.has(c.key)} onChange={() => toggle(c.key)} /> {c.label}</label>)}</div>
      )}
      {!data ? <Loading error={error} /> : !rows.length ? <div className="empty-note">No reservations match.</div> : (
        <div className="table-wrap"><table className="data-table compact rs-table">
          <thead><tr>{cols.map((c) => (
            <th key={c.key} className="sortable" style={c.right ? { textAlign: "right" } : undefined}
              onClick={() => setSort(sort?.key === c.key ? { key: c.key, dir: sort.dir === 1 ? -1 : 1 } : { key: c.key, dir: 1 })}>
              {c.label}{sort?.key === c.key ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</th>
          ))}</tr></thead>
          <tbody>{rows.map((r: any) => (
            <tr key={r.id} className="clickable" onClick={() => { window.location.hash = `#/reservations/${r.id}`; }}>
              {cols.map((c) => <td key={c.key} style={c.right ? { textAlign: "right" } : undefined}>{c.cell ? c.cell(r) : c.val(r)}</td>)}
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}
