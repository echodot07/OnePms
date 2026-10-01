import { useEffect, useState } from "react";
import { api, dollars } from "../api";
import { Loading, Sheet, useDialog, useDnrGuard, useLoad, useMe, useToast } from "../ui";
import { ArrowLeftFromLine, ArrowRightToLine, BedDouble, DollarSign, Footprints, Percent, Plus, RotateCw, Users, X } from "lucide-react";
import { PayForm } from "./FolioPanel";
import { addDays, searchLink } from "./Reservations";
import { SmartTable } from "../smartTable";

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const HK: Record<string, { label: string; cls: string }> = {
  clean: { label: "Clean", cls: "green" }, inspected: { label: "Inspected", cls: "green" },
  dirty: { label: "Dirty", cls: "red" }, in_progress: { label: "Being cleaned", cls: "orange" },
};
const open = (id: string) => { window.location.hash = `#/reservations/${id}`; };
const matches = (q: string, x: any) => !q || `${x.lastName} ${x.firstName} ${x.roomNumber ?? ""}`.toLowerCase().includes(q.toLowerCase());

/** Front-desk home, laid out like the classic PMS dashboard. */
export function Dashboard() {
  const { me, can } = useMe();
  const [date, setDate] = useState(me.businessDate);
  const { data, error, reload } = useLoad<any>(`/dashboard?date=${date}`);
  const [checkout, setCheckout] = useState<any>(null);
  const [inHouse, setInHouse] = useState(false);
  useEffect(() => { const t = setInterval(reload, 60_000); return () => clearInterval(t); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className="dash-bar">
        <h1>Bookings</h1>
        <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} />
        <button className="btn sm" onClick={reload} title="Refresh" aria-label="Refresh"><RotateCw /></button>
        {date !== me.businessDate && <button className="btn sm" onClick={() => setDate(me.businessDate)}>Back to today</button>}
        <button className="btn" onClick={() => setInHouse(true)}><Users /> In house</button>
        <span className="muted" style={{ marginLeft: "auto" }}>Business date {me.businessDate}</span>
        {can("reservation.create") && <>
          <a className="btn walkin-btn" href="#/reservations/walkin"><Footprints /> Walk-in</a>
          <a className="btn" href="#/reservations/new"><Plus /> New Reservation</a>
        </>}
      </div>
      {!data ? <Loading error={error} /> : <>
        <Tiles t={data.tiles} date={data.date} />
        <Arrivals data={data} onChanged={reload} />
        <Departures data={data} onCheckout={setCheckout} />
        <Sheet open={inHouse} onClose={() => setInHouse(false)} wide>{inHouse && <InHouseList />}</Sheet>
      </>}
      <Sheet open={!!checkout} onClose={() => setCheckout(null)}>
        {checkout && <CheckoutSheet row={checkout} onDone={() => { setCheckout(null); reload(); }} />}
      </Sheet>
    </>
  );
}

function Tiles({ t, date }: { t: any; date: string }) {
  const next = addDays(date, 1);
  const staying = searchLink({ arrivalTo: date, departureFrom: next, status: "live" });
  const line = (label: string, v: string | number) => <div className="dash-line"><span>{label}</span><b>{v}</b></div>;
  return (
    <div className="dash-tiles">
      <a className="dash-tile t-arr" href={searchLink({ arrivalFrom: date, arrivalTo: date, status: "not_cancelled" })} title="Search these reservations"><div className="dash-top"><h3>Arrivals</h3><span className="dash-ico"><ArrowRightToLine /></span></div><div className="dash-num">{t.arrivals.due}</div>
        {line("Transient", t.arrivals.transient)}{line("Group", t.arrivals.group)}{line("Checked in today", t.arrivals.done)}</a>
      <a className="dash-tile t-dep" href={searchLink({ departureFrom: date, departureTo: date, status: "not_cancelled" })} title="Search these reservations"><div className="dash-top"><h3>Departures</h3><span className="dash-ico"><ArrowLeftFromLine /></span></div><div className="dash-num">{t.departures.due}</div>
        {line("Transient", t.departures.transient)}{line("Group", t.departures.group)}{line("Checked out today", t.departures.done)}</a>
      <a className="dash-tile t-stay" href={searchLink({ arrivalTo: addDays(date, -1), departureFrom: next, status: "live" })} title="Search these reservations"><div className="dash-top"><h3>Stayovers</h3><span className="dash-ico"><BedDouble /></span></div><div className="dash-num">{t.stayovers.count}</div>
        {line("Transient", t.stayovers.transient)}{line("Group", t.stayovers.group)}</a>
      <a className="dash-tile t-occ" href={staying} title="Search these reservations"><div className="dash-top"><h3>Occupancy</h3><span className="dash-ico"><Percent /></span></div><div className="dash-num">{t.occupancy.percent.toFixed(2)}%</div>
        {line("Sold", t.occupancy.sold)}{line("Left to sell", t.occupancy.leftToSell)}{line("Out of order", t.occupancy.outOfOrder)}{line("Adults / Children", `${t.occupancy.adults} / ${t.occupancy.children}`)}</a>
      <a className="dash-tile t-rate" href={staying} title="Search these reservations"><div className="dash-top"><h3>Tonight's Rate</h3><span className="dash-ico"><DollarSign /></span></div><div className="dash-num">{t.revenue.barCents == null ? "—" : dollars(t.revenue.barCents)}</div>
        {line("ADR", dollars(t.revenue.adrCents))}{line("RevPAR", dollars(t.revenue.revparCents))}{line("Projected", dollars(t.revenue.projectedCents))}</a>
    </div>
  );
}

function Search({ q, setQ }: { q: string; setQ: (v: string) => void }) {
  return (
    <div className="dash-search">
      <input placeholder="Name, Room #" value={q} onChange={(e) => setQ(e.target.value)} />
      {q && <button className="btn sm" onClick={() => setQ("")} aria-label="Clear"><X size={16} /></button>}
    </div>
  );
}

function Arrivals({ data, onChanged }: { data: any; onChanged: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const rows = data.arrivals.filter((x: any) => matches(q, x));

  const dnrGuard = useDnrGuard();
  const checkIn = async (x: any) => {
    const dirty = x.housekeepingStatus === "dirty" || x.housekeepingStatus === "in_progress";
    if (dirty && !(await dialog.confirm({ title: `Room ${x.roomNumber} isn't clean yet`, message: "Housekeeping hasn't finished this room. Check the guest in anyway?", ok: "Check in anyway" }))) return;
    setBusy(x.id);
    try {
      const r = await dnrGuard((ack) => api("POST", `/reservations/${x.id}/check-in`, { allowDirty: dirty, ...(ack ? { dnrAcknowledged: true } : {}) }));
      if (r !== null) { toast(`${x.firstName} ${x.lastName} checked in to ${x.roomNumber}`); onChanged(); }
    }
    catch (e: any) {
      const need = e?.data?.paymentNeeded;
      if (need) {
        if (await dialog.confirm({ title: "💳 Payment needed before check-in", message: <p>{need.message}</p>, ok: "Take payment", cancel: "Not now" })) window.location.hash = `#/reservations/${x.id}?pay=${need.neededCents}`;
      } else toast(e.message, "error");
    } finally { setBusy(null); }
  };

  return (
    <div className="panel dash-panel">
      <div className="dash-panel-head"><h2>Arrivals</h2><Search q={q} setQ={setQ} /></div>
      <SmartTable id="dashboard-1"><table className="data-table">
        <thead><tr><th>Last Name</th><th>First Name</th><th>Room #</th><th>Room Type</th><th>Room Status</th><th style={{ textAlign: "right" }}>Check In</th></tr></thead>
        <tbody>
          {!rows.length && <tr><td colSpan={6} className="muted">{q ? "No matches." : "No arrivals left."}</td></tr>}
          {rows.map((x: any) => (
            <tr key={x.id} className="clickable" onClick={() => open(x.id)}>
              <td><b>{x.lastName}</b>{x.isTest && <span className="test-badge" title="SHR mock test reservation. Not counted in any number.">Test</span>}{x.arrivalDate < data.date && <span className="pill orange" style={{ marginLeft: 6 }}>Late, due {x.arrivalDate}</span>}</td>
              <td>{x.firstName}</td>
              <td>{x.roomNumber ?? <span className="pill orange">Unassigned</span>}</td>
              <td>{x.roomTypeCode}</td>
              <td>{x.roomNumber ? <span className={`pill ${HK[x.housekeepingStatus]?.cls ?? ""}`}>{HK[x.housekeepingStatus]?.label ?? x.housekeepingStatus}</span> : "—"}</td>
              <td style={{ textAlign: "right" }} onClick={(e) => e.stopPropagation()}>
                {!data.isToday ? <small className="muted">Due {x.arrivalDate}</small>
                  : !x.roomNumber ? <button className="btn sm" onClick={() => open(x.id)}>Assign room</button>
                  : <button className="btn sm primary" disabled={!can("reservation.checkin") || busy === x.id} onClick={() => checkIn(x)}>{busy === x.id ? "…" : "Check In"}</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table></SmartTable>
    </div>
  );
}

function Departures({ data, onCheckout }: { data: any; onCheckout: (row: any) => void }) {
  const { can } = useMe();
  const [q, setQ] = useState("");
  const rows = data.departures.filter((x: any) => matches(q, x));
  return (
    <div className="panel dash-panel">
      <div className="dash-panel-head"><h2>Departures</h2><Search q={q} setQ={setQ} /></div>
      <SmartTable id="dashboard-2"><table className="data-table">
        <thead><tr><th>Last Name</th><th>First Name</th><th>Room #</th><th style={{ textAlign: "right" }}>Folio Balance</th><th style={{ textAlign: "right" }}>Check Out</th></tr></thead>
        <tbody>
          {!rows.length && <tr><td colSpan={5} className="muted">{q ? "No matches." : "No departures left."}</td></tr>}
          {rows.map((x: any) => {
            const due = x.checkout?.dueCents ?? null;
            return (
              <tr key={x.id} className="clickable" onClick={() => open(x.id)}>
                <td><b>{x.lastName}</b>{x.isTest && <span className="test-badge" title="SHR mock test reservation. Not counted in any number.">Test</span>}{x.departureDate < data.date && <span className="pill red" style={{ marginLeft: 6 }}>Overdue, was {x.departureDate}</span>}</td>
                <td>{x.firstName}</td>
                <td>{x.roomNumber}</td>
                <td style={{ textAlign: "right" }} className={due > 0 ? "amt-due" : due < 0 ? "amt-credit" : ""}>
                  {due == null ? "—" : <>{dollars(due)}{x.checkout.depositCoversCents > 0 && <small className="muted" style={{ display: "block" }}>deposit covers {dollars(x.checkout.depositCoversCents)}</small>}</>}
                </td>
                <td style={{ textAlign: "right" }} onClick={(e) => e.stopPropagation()}>
                  {!data.isToday ? <small className="muted">Due {x.departureDate}</small>
                    : <button className={`btn sm ${x.checkout.payNowCents > 0 ? "" : "primary"}`} disabled={!can("reservation.checkout")} onClick={() => onCheckout(x)}>
                      {x.checkout.payNowCents > 0 ? `Pay ${dollars(x.checkout.payNowCents)} & Check Out` : "Check Out"}</button>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table></SmartTable>
    </div>
  );
}

/** Collect what's owed (if anything), then check out, in one place. */
function CheckoutSheet({ row, onDone }: { row: any; onDone: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const preview = useLoad<any>(`/reservations/${row.id}/checkout-preview`);
  const folio = useLoad<any>(`/reservations/${row.id}/folio`);
  const [busy, setBusy] = useState(false);
  const p = preview.data;
  const name = `${row.firstName} ${row.lastName}`;

  const checkOut = async () => {
    await api("POST", `/reservations/${row.id}/check-out`, {});
    toast(`${name} checked out. Room ${row.roomNumber} marked dirty.`);
    onDone();
  };
  const payAndCheckOut = async (body: object) => {
    setBusy(true);
    try {
      await api("POST", `/folios/${folio.data.folio.id}/payments`, { ...body, idempotencyKey: newKey() });
      toast("Payment approved");
      await checkOut();
    } catch (e: any) { toast(e.message, "error"); preview.reload(); folio.reload(); }
    finally { setBusy(false); }
  };
  const justCheckOut = async () => {
    setBusy(true);
    try { await checkOut(); } catch (e: any) { toast(e.message, "error"); preview.reload(); } finally { setBusy(false); }
  };

  if (!p || !folio.data) return <div className="sheet-body"><Loading error={preview.error ?? folio.error} /></div>;
  const line = (label: string, v: string, strong = false) => <div className="co-line"><span>{label}</span>{strong ? <b>{v}</b> : <span>{v}</span>}</div>;
  return (
    <div className="sheet-body">
      <div className="eyebrow">Check out</div>
      <h2 style={{ margin: "2px 0 4px" }}>{name}</h2>
      <p className="muted" style={{ marginTop: 0 }}>Room {row.roomNumber} · {row.roomTypeCode} · {row.arrivalDate} → {row.departureDate} · conf {row.confirmationNumber}</p>

      <div className="co-box">
        {line("Folio balance now", dollars(p.balanceCents))}
        {p.unpostedNights > 0 && line(`${p.unpostedNights} night${p.unpostedNights > 1 ? "s" : ""} not posted yet (room + tax)`, dollars(p.unpostedCents))}
        {p.depositCents > 0 && line(`Security deposit ${p.depositAuthorizeOnly ? "(card hold)" : "(held)"}`, `− ${dollars(p.depositCoversCents)}`)}
        <div className="co-total">{line(p.dueCents < 0 ? "Guest credit" : "To pay now", dollars(Math.abs(p.dueCents < 0 ? p.dueCents : p.payNowCents)), true)}</div>
        {p.depositCents > p.depositCoversCents && <small className="muted">{dollars(p.depositCents - p.depositCoversCents)} of the deposit goes back to the guest.</small>}
      </div>

      {p.dueCents < 0 ? (
        <div className="info-box warn-box">The guest has a credit of {dollars(-p.dueCents)}. Refund it on the folio first. <a href={`#/reservations/${row.id}`}>Open reservation →</a></div>
      ) : p.payNowCents > 0 ? (
        can("payment.take") ? (
          <div className="inline-form">
            <PayForm key={p.payNowCents} balance={p.payNowCents} folioBalance={folio.data.balanceCents} auths={folio.data.authorizations} cards={folio.data.cardsOnFile} shiftOpen={folio.data.myShiftOpen} busy={busy}
              title={`Collect ${dollars(p.payNowCents)}`} label={`Pay & Check Out`} onSave={payAndCheckOut} onCancel={onDone} />
          </div>
        ) : <div className="info-box warn-box">Balance due. You don't have permission to take payments.</div>
      ) : (
        <div className="action-row">
          <button className="btn primary" disabled={busy} onClick={justCheckOut}>{busy ? "Checking out…" : "Check Out"}</button>
          <button className="btn" onClick={onDone}>Cancel</button>
        </div>
      )}
      <p style={{ marginTop: 16 }}><a href={`#/reservations/${row.id}`}>Open the full reservation and folio →</a></p>
    </div>
  );
}

/** Everyone checked in right now: name, room, check-in and check-out. */
function InHouseList() {
  const { data, error } = useLoad<{ rows: any[] }>("/reservation-search?status=checked_in&sort=room&limit=1000");
  const [q, setQ] = useState("");
  const d = (x: string) => new Date(x + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric", year: "numeric" });
  const rows = (data?.rows ?? []).filter((r) => !q || `${r.firstName} ${r.lastName} ${r.roomNumber ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="sheet-form">
      <div className="sheet-title-row"><h2>In house {data ? `(${data.rows.length})` : ""}</h2><input className="search-sm" placeholder="Find name or room" value={q} onChange={(e) => setQ(e.target.value)} autoFocus /></div>
      {!data ? <Loading error={error} /> : !rows.length ? <div className="empty-note">{q ? "No one matches." : "No guests are checked in."}</div> : (
        <SmartTable id="dashboard-3"><table className="data-table">
          <thead><tr><th>Room</th><th>First name</th><th>Last name</th><th>Check-in</th><th>Check-out</th><th style={{ textAlign: "right" }}>Balance</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className="clickable" onClick={() => open(r.id)}>
              <td><b>{r.roomNumber ?? "—"}</b> <small className="muted">{r.roomTypeCode}</small></td>
              <td>{r.firstName}</td><td><b>{r.lastName}</b></td>
              <td>{d(r.arrivalDate)}</td><td>{d(r.departureDate)}</td>
              <td style={{ textAlign: "right" }} className={r.balanceCents > 0 ? "amt-owed" : r.balanceCents < 0 ? "amt-credit" : ""}>{dollars(r.balanceCents)}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </div>
  );
}
