import { useEffect, useState } from "react";
import { Loading, PageHead, useLoad, useMe } from "../ui";
import { ReservationEditor } from "./ReservationEditor";

const VIEWS = [
  { id: "arrivals", label: "Arrivals" },
  { id: "inhouse", label: "In house" },
  { id: "departures", label: "Departures" },
  { id: "upcoming", label: "Upcoming" },
  { id: "all", label: "All / search" },
] as const;

const STATUS: Record<string, { label: string; cls: string }> = {
  confirmed: { label: "Confirmed", cls: "" },
  tentative: { label: "Tentative", cls: "" },
  checked_in: { label: "In house", cls: "green" },
  checked_out: { label: "Checked out", cls: "" },
  cancelled: { label: "Cancelled", cls: "red" },
  no_show: { label: "No-show", cls: "orange" },
};

const shortDate = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
const nightsOf = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/** #/reservations → list · #/reservations/new · #/reservations/walkin · #/reservations/<id> → full screen */
export function Reservations({ sub }: { sub: string | undefined }) {
  if (sub === "new" || sub === "walkin") return <ReservationEditor key={sub} id={null} walkIn={sub === "walkin"} />;
  if (sub) return <ReservationEditor key={sub} id={sub} walkIn={false} />;
  return <ReservationList />;
}

function ReservationList() {
  const { can } = useMe();
  const [view, setView] = useState<string>("arrivals");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const { data, error } = useLoad<{ businessDate: string; rows: any[] }>(`/reservations?view=${view}${search ? `&q=${encodeURIComponent(search)}` : ""}`);

  useEffect(() => { const h = setTimeout(() => setSearch(q.trim()), 250); return () => clearTimeout(h); }, [q]);

  return (
    <>
      <PageHead eyebrow="Front desk" title="Reservations" sub={data ? `Business date ${data.businessDate}` : undefined}
        actions={can("reservation.create") && <>
          <a className="btn" href="#/reservations/walkin">🚶 Walk-in</a>
          <a className="btn primary" href="#/reservations/new">＋ New reservation</a>
        </>} />
      <div className="room-toolbar">
        <div className="subnav" style={{ margin: 0 }}>
          {VIEWS.map((v) => <button key={v.id} className={view === v.id ? "active" : ""} onClick={() => setView(v.id)}>{v.label}</button>)}
        </div>
        <input className="search-sm" style={{ minWidth: 240 }} placeholder="Name, confirmation or phone" value={q}
          onChange={(e) => { setQ(e.target.value); if (e.target.value && view !== "all") setView("all"); }} />
      </div>
      <div className="panel">
        {!data ? <Loading error={error} /> : !data.rows.length ? (
          <div className="empty-note">{search ? "No matches." : view === "arrivals" ? "No arrivals left today." : "Nothing here."}</div>
        ) : (
          <div className="table-wrap"><table className="data-table">
            <thead><tr><th>Guest</th><th>Conf.</th><th>Dates</th><th>Nights</th><th>Room</th><th>Status</th></tr></thead>
            <tbody>{data.rows.map((r) => (
              <tr key={r.id} className="clickable" onClick={() => { window.location.hash = `#/reservations/${r.id}`; }}>
                <td><b>{r.guestName}</b>{r.guestPhone && <small className="muted" style={{ display: "block" }}>{r.guestPhone}</small>}</td>
                <td>{r.confirmationNumber}</td>
                <td>{shortDate(r.arrivalDate)} → {shortDate(r.departureDate)}</td>
                <td>{nightsOf(r.arrivalDate, r.departureDate)}</td>
                <td>{r.roomNumber ?? <span className="pill orange">Unassigned</span>} <small className="muted">{r.roomTypeCode}</small></td>
                <td><span className={`pill ${STATUS[r.status]?.cls ?? ""}`}>{STATUS[r.status]?.label ?? r.status}</span></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
