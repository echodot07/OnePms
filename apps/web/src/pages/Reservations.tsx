import { useEffect, useState, type FormEvent } from "react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, Sheet, useLoad, useMe, useToast } from "../ui";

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
const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

export function Reservations({ openId }: { openId: string | undefined }) {
  const { can } = useMe();
  const [view, setView] = useState<string>("arrivals");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState<null | { walkIn: boolean }>(null);
  const { data, error, reload } = useLoad<{ businessDate: string; rows: any[] }>(`/reservations?view=${view}${search ? `&q=${encodeURIComponent(search)}` : ""}`);

  useEffect(() => { const h = setTimeout(() => setSearch(q.trim()), 250); return () => clearTimeout(h); }, [q]);

  const open = (id: string | null) => { window.location.hash = id ? `#/reservations/${id}` : "#/reservations"; };

  return (
    <>
      <PageHead eyebrow="Front desk" title="Reservations" sub={data ? `Business date ${data.businessDate}` : undefined}
        actions={can("reservation.create") && <>
          <button className="btn" onClick={() => setCreating({ walkIn: true })}>🚶 Walk-in</button>
          <button className="btn primary" onClick={() => setCreating({ walkIn: false })}>＋ New reservation</button>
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
              <tr key={r.id} className="clickable" onClick={() => open(r.id)}>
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

      <Sheet open={!!creating} onClose={() => setCreating(null)} wide>
        {creating && data && <NewReservation walkIn={creating.walkIn} businessDate={data.businessDate}
          onDone={(id) => { setCreating(null); reload(); open(id); }} />}
      </Sheet>
      <Sheet open={!!openId} onClose={() => open(null)} wide>
        {openId && <ReservationDetail id={openId} onChanged={reload} />}
      </Sheet>
    </>
  );
}

// ================================================================ New reservation
function NewReservation({ walkIn, businessDate, onDone }: { walkIn: boolean; businessDate: string; onDone: (id: string) => void }) {
  const { can } = useMe();
  const toast = useToast();
  const [arrival, setArrival] = useState(businessDate);
  const [departure, setDeparture] = useState(addDays(businessDate, 1));
  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [typeId, setTypeId] = useState<string | null>(null);
  const [roomId, setRoomId] = useState<string>("");
  const [guest, setGuest] = useState<any | null>(null);
  const [newGuest, setNewGuest] = useState({ firstName: "", lastName: "", phone: "", email: "" });
  const [guestQ, setGuestQ] = useState("");
  const [override, setOverride] = useState("");
  const [notes, setNotes] = useState("");
  const [channel, setChannel] = useState(walkIn ? "walk_in" : "phone");
  const [busy, setBusy] = useState(false);

  const validDates = departure > arrival;
  const avail = useLoad<any[]>(validDates ? `/availability?arrival=${arrival}&departure=${departure}` : null);
  const rooms = useLoad<any[]>(typeId && validDates ? `/available-rooms?roomTypeId=${typeId}&from=${arrival}&to=${departure}` : null);
  const guests = useLoad<any[]>(guestQ.trim().length >= 2 ? `/guests?q=${encodeURIComponent(guestQ.trim())}` : null);
  const type = avail.data?.find((t) => t.id === typeId);

  useEffect(() => { setRoomId(""); }, [typeId, arrival, departure]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!typeId) return toast("Pick a room type", "error");
    if (!guest && (!newGuest.firstName || !newGuest.lastName)) return toast("Enter the guest's name", "error");
    if (walkIn && !roomId) return toast("Pick a room for the walk-in", "error");
    setBusy(true);
    try {
      const r = await api<{ id: string; confirmationNumber: string }>("POST", "/reservations", {
        guest: guest ? { id: guest.id } : { ...newGuest, email: newGuest.email || null, phone: newGuest.phone || null },
        arrivalDate: arrival, departureDate: departure, roomTypeId: typeId, roomId: roomId || null, adults, children, channel,
        rateOverrideCents: override ? Math.round(Number(override) * 100) : null, specialRequests: notes || null, checkInNow: walkIn,
      });
      toast(walkIn ? `Checked in · ${r.confirmationNumber}` : `Booked · ${r.confirmationNumber}`);
      onDone(r.id);
    } catch (err: any) {
      toast(err.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const nights = validDates ? nightsOf(arrival, departure) : 0;
  const overrideCents = override ? Math.round(Number(override) * 100) : null;

  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>{walkIn ? "Walk-in" : "New reservation"}</h2>

      <div className="form-grid cols-4">
        <Field label="Arrival"><input type="date" value={arrival} min={businessDate} disabled={walkIn} onChange={(e) => setArrival(e.target.value)} required /></Field>
        <Field label="Departure"><input type="date" value={departure} min={addDays(arrival, 1)} onChange={(e) => setDeparture(e.target.value)} required /></Field>
        <Field label="Adults"><input type="number" min={1} max={12} value={adults} onChange={(e) => setAdults(Number(e.target.value))} /></Field>
        <Field label="Children"><input type="number" min={0} max={12} value={children} onChange={(e) => setChildren(Number(e.target.value))} /></Field>
      </div>
      {!validDates && <div className="form-error">Departure must be after arrival.</div>}

      {validDates && (
        <div>
          <h3 className="sheet-h" style={{ marginTop: 4 }}>Room type · {nights} night{nights === 1 ? "" : "s"}</h3>
          {!avail.data ? <p className="muted">{avail.error ?? "Checking availability…"}</p> : (
            <div className="type-cards">
              {avail.data.map((t) => {
                const full = t.available <= 0, tooMany = adults + children > t.maxOccupancy;
                return (
                  <button type="button" key={t.id} disabled={full || tooMany || !t.quote}
                    className={`type-card ${typeId === t.id ? "active" : ""}`} onClick={() => setTypeId(t.id)}>
                    <b>{t.code}</b><small>{t.name}</small>
                    <span className="price">{t.quote ? `${dollars(t.quote.avgRateCents)}/night` : "No rate set"}</span>
                    <span className={`left ${t.available <= 3 ? "low" : ""}`}>{full ? "Sold out" : tooMany ? `Max ${t.maxOccupancy} guests` : `${t.available} left`}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {type && (
        <div className="form-grid cols-2">
          <Field label={walkIn ? "Room" : "Room (optional)"}>
            <select value={roomId} onChange={(e) => setRoomId(e.target.value)} required={walkIn}>
              <option value="">{walkIn ? "Pick a room" : "Assign later"}</option>
              {rooms.data?.map((r) => (
                <option key={r.id} value={r.id} disabled={walkIn && (r.serviceStatus !== "in_service")}>
                  {r.number} · {r.serviceStatus !== "in_service" ? "Out of order" : r.housekeepingStatus}
                </option>
              ))}
            </select>
          </Field>
          {can("rate.override") && (
            <Field label="Rate per night (optional)" hint={`Standard ${dollars(type.quote?.avgRateCents)}. Change needs manager rights.`}>
              <input type="number" min={0} step="0.01" value={override} placeholder={((type.quote?.avgRateCents ?? 0) / 100).toFixed(2)} onChange={(e) => setOverride(e.target.value)} />
            </Field>
          )}
        </div>
      )}

      <div>
        <h3 className="sheet-h" style={{ marginTop: 4 }}>Guest</h3>
        {guest ? (
          <div className="info-box row-between">
            <div><b>{guest.firstName} {guest.lastName}</b><br /><small className="muted">{[guest.phone, guest.email].filter(Boolean).join(" · ") || "No contact details"} · {guest.stays} past stays</small></div>
            <button type="button" className="btn sm" onClick={() => setGuest(null)}>Change</button>
          </div>
        ) : (
          <>
            <Field label="Find returning guest"><input value={guestQ} placeholder="Type a name, phone or email" onChange={(e) => setGuestQ(e.target.value)} /></Field>
            {guests.data && guestQ.trim().length >= 2 && (
              <div className="pick-list">
                {guests.data.length ? guests.data.map((g) => (
                  <button type="button" key={g.id} disabled={g.isDoNotRent} onClick={() => setGuest(g)}>
                    <b>{g.firstName} {g.lastName}</b> <small>{[g.phone, g.email].filter(Boolean).join(" · ")}</small>
                    {g.isDoNotRent && <span className="pill red">Do not rent</span>}
                  </button>
                )) : <p className="muted" style={{ margin: 0 }}>No match. Enter a new guest below.</p>}
              </div>
            )}
            <div className="form-grid cols-4" style={{ marginTop: 10 }}>
              <Field label="First name"><input value={newGuest.firstName} onChange={(e) => setNewGuest({ ...newGuest, firstName: e.target.value })} /></Field>
              <Field label="Last name"><input value={newGuest.lastName} onChange={(e) => setNewGuest({ ...newGuest, lastName: e.target.value })} /></Field>
              <Field label="Phone"><input type="tel" value={newGuest.phone} onChange={(e) => setNewGuest({ ...newGuest, phone: e.target.value })} /></Field>
              <Field label="Email"><input type="email" value={newGuest.email} onChange={(e) => setNewGuest({ ...newGuest, email: e.target.value })} /></Field>
            </div>
          </>
        )}
      </div>

      <div className="form-grid cols-2">
        {!walkIn && (
          <Field label="Booked by">
            <select value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="phone">Phone</option><option value="direct">Direct / email</option><option value="walk_in">Walk-in</option>
            </select>
          </Field>
        )}
        <Field label="Notes / requests" wide={walkIn}><input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. ground floor, late arrival" /></Field>
      </div>

      {type?.quote && (
        <div className="summary-strip">
          <div><span>Nights</span><b>{nights}</b></div>
          <div><span>Room</span><b>{dollars(overrideCents != null ? overrideCents * nights : type.quote.roomCents)}</b></div>
          <div><span>Tax (est.)</span><b>{overrideCents != null ? "on save" : dollars(type.quote.taxCents)}</b></div>
          <div><span>Total (est.)</span><b>{overrideCents != null ? "on save" : dollars(type.quote.totalCents)}</b></div>
        </div>
      )}

      <button className="btn primary block" disabled={busy || !typeId}>{busy ? "Saving…" : walkIn ? "Check in walk-in" : "Book reservation"}</button>
    </form>
  );
}

// ================================================================ Detail
function ReservationDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const { data, error, reload } = useLoad<any>(`/reservations/${id}`);
  const [mode, setMode] = useState<null | "dates" | "move" | "cancel" | "assign">(null);
  const [busy, setBusy] = useState(false);

  const act = async (path: string, body: object, msg: string) => {
    setBusy(true);
    try {
      await api("POST", `/reservations/${id}/${path}`, body);
      toast(msg);
      setMode(null);
      reload();
      onChanged();
      return true;
    } catch (e: any) {
      toast(e.message, "error");
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <Loading error={error} />;
  const { reservation: r, guest, rooms, nights, totals, events, businessDate } = data;
  const active = rooms.find((x: any) => x.state === "active");
  const st = STATUS[r.status] ?? { label: r.status, cls: "" };
  const dueToday = r.status === "confirmed" && r.arrivalDate === businessDate;
  const roomDirty = active?.housekeepingStatus === "dirty" || active?.housekeepingStatus === "in_progress";

  const checkIn = async () => {
    if (roomDirty && !window.confirm(`Room ${active.roomNumber} isn't clean yet. Check in anyway?`)) return;
    await act("check-in", { allowDirty: roomDirty }, `${guest.firstName} checked in to ${active.roomNumber}`);
  };

  return (
    <div className="sheet-form">
      <div className="sheet-top"><span className={`pill ${st.cls}`}>{st.label}</span><span className="muted">Conf. <b>{r.confirmationNumber}</b></span></div>
      <h2 style={{ marginTop: 0 }}>{guest.firstName} {guest.lastName}</h2>
      <p className="muted">{[guest.phone, guest.email].filter(Boolean).join(" · ") || "No contact details"}{guest.isDoNotRent && <span className="pill red" style={{ marginLeft: 8 }}>Do not rent</span>}</p>

      <div className="summary-strip">
        <div><span>Arrive</span><b>{shortDate(r.arrivalDate)}</b></div>
        <div><span>Depart</span><b>{shortDate(r.departureDate)}</b></div>
        <div><span>Room</span><b>{active?.roomNumber ?? "—"} <small>{active?.roomTypeCode}</small></b></div>
        <div><span>Guests</span><b>{r.adults + r.children}</b></div>
      </div>

      {r.specialRequests && <div className="info-box">📝 {r.specialRequests}</div>}
      {r.cancellationReason && <div className="info-box">Cancelled: {r.cancellationReason}</div>}

      {/* Actions */}
      <div className="action-row">
        {r.status === "confirmed" && can("reservation.checkin") && (
          <button className="btn primary" disabled={busy || !dueToday || !active?.roomId} onClick={checkIn}
            title={!dueToday ? `Arrival is ${r.arrivalDate}` : !active?.roomId ? "Assign a room first" : ""}>✓ Check in</button>
        )}
        {r.status === "checked_in" && can("reservation.checkout") && (
          <button className="btn primary" disabled={busy} onClick={() => {
            const early = r.departureDate > businessDate;
            if (early && !window.confirm(`Departure is ${r.departureDate}. Check out early today? Unused nights are released.`)) return;
            act("check-out", {}, `${guest.firstName} checked out. Room ${active?.roomNumber} marked dirty.`);
          }}>Check out</button>
        )}
        {r.status === "confirmed" && can("reservation.modify") && <button className="btn" onClick={() => setMode("assign")}>{active?.roomId ? "Change room" : "Assign room"}</button>}
        {r.status === "checked_in" && can("reservation.move") && <button className="btn" onClick={() => setMode("move")}>Move room</button>}
        {(r.status === "confirmed" || r.status === "checked_in") && can("reservation.modify") && <button className="btn" onClick={() => setMode("dates")}>{r.status === "checked_in" ? "Extend / shorten" : "Change dates"}</button>}
        {r.status === "confirmed" && can("reservation.cancel") && <button className="btn danger" onClick={() => setMode("cancel")}>Cancel</button>}
        {r.status === "confirmed" && r.arrivalDate <= businessDate && can("reservation.no_show") && (
          <button className="btn danger" disabled={busy} onClick={() => window.confirm("Mark as no-show? The room is released.") && act("no-show", {}, "Marked no-show")}>No-show</button>
        )}
      </div>

      {mode === "dates" && <DatesForm r={r} businessDate={businessDate} busy={busy} onSave={(a, d) => act("change-dates", { arrivalDate: a, departureDate: d }, "Dates updated")} onCancel={() => setMode(null)} />}
      {mode === "cancel" && <CancelForm busy={busy} onSave={(reason) => act("cancel", { reason }, "Reservation cancelled")} onCancel={() => setMode(null)} />}
      {(mode === "assign" || mode === "move") && active && (
        <RoomPicker mode={mode} reservationId={id} active={active} from={mode === "move" ? businessDate : active.startDate} to={active.endDate} busy={busy}
          onSave={(roomId, extra) => mode === "assign" ? act("assign-room", { roomId }, "Room assigned") : act("move", { roomId, ...extra }, "Guest moved")}
          onCancel={() => setMode(null)} />
      )}

      <h3 className="sheet-h">Nightly rates</h3>
      {nights.length ? (
        <div className="table-wrap"><table className="data-table compact">
          <thead><tr><th>Night</th><th>Rate</th><th>Tax</th><th>Total</th></tr></thead>
          <tbody>
            {nights.map((n: any, i: number) => (
              <tr key={n.date}><td>{i + 1}. {shortDate(n.date)}</td><td>{dollars(n.rateCents)}</td><td>{n.taxCents ? dollars(n.taxCents) : <span className="pill green">Tax-free</span>}</td><td>{dollars(n.rateCents + n.taxCents)}</td></tr>
            ))}
            <tr className="total-row"><td>Total (est.)</td><td>{dollars(totals.roomCents)}</td><td>{dollars(totals.taxCents)}</td><td>{dollars(totals.totalCents)}</td></tr>
          </tbody>
        </table></div>
      ) : <p className="muted">No nights (cancelled or no-show).</p>}
      <p className="hint">Charges are posted to the folio each night by the night audit (coming with Folios).</p>

      {rooms.length > 1 && (<>
        <h3 className="sheet-h">Room history</h3>
        <ul className="history">{rooms.map((x: any) => <li key={x.id}><b>{x.roomNumber ?? "Unassigned"}</b> {x.roomTypeCode} · {shortDate(x.startDate)} → {shortDate(x.endDate)} <small>{x.state}</small></li>)}</ul>
      </>)}

      <h3 className="sheet-h">Activity</h3>
      <ul className="history">
        {events.map((e: any) => (
          <li key={e.id}><b>{e.eventType.replace(/_/g, " ")}</b> {describe(e)}<small>{new Date(e.createdAt).toLocaleString()} · {e.by ?? "System"}</small></li>
        ))}
      </ul>
    </div>
  );
}

function describe(e: any) {
  const d = e.details ?? {};
  if (d.room) return `· room ${d.room}`;
  if (d.from && d.to && typeof d.from === "string") return `· ${d.from} → ${d.to}${d.reason ? ` (${d.reason})` : ""}`;
  if (Array.isArray(d.to)) return `· ${d.to[0]} → ${d.to[1]}`;
  if (d.reason) return `· ${d.reason}`;
  if (d.roomType) return `· ${d.roomType}, ${d.nights} nights, ${d.channel}`;
  return "";
}

function DatesForm({ r, businessDate, busy, onSave, onCancel }: { r: any; businessDate: string; busy: boolean; onSave: (a: string, d: string) => void; onCancel: () => void }) {
  const [a, setA] = useState(r.arrivalDate);
  const [d, setD] = useState(r.departureDate);
  const inHouse = r.status === "checked_in";
  return (
    <div className="inline-form">
      <div className="form-grid cols-2">
        <Field label="Arrival"><input type="date" value={a} min={businessDate} disabled={inHouse} onChange={(e) => setA(e.target.value)} /></Field>
        <Field label="Departure"><input type="date" value={d} min={inHouse ? addDays(businessDate, 1) : addDays(a, 1)} onChange={(e) => setD(e.target.value)} /></Field>
      </div>
      <div className="action-row"><button className="btn primary" disabled={busy || d <= a} onClick={() => onSave(a, d)}>Save dates</button><button className="btn" onClick={onCancel}>Back</button></div>
    </div>
  );
}

function CancelForm({ busy, onSave, onCancel }: { busy: boolean; onSave: (reason: string) => void; onCancel: () => void }) {
  const [reason, setReason] = useState("");
  return (
    <div className="inline-form">
      <Field label="Reason for cancelling"><input value={reason} autoFocus onChange={(e) => setReason(e.target.value)} placeholder="e.g. Guest called, plans changed" /></Field>
      <div className="action-row"><button className="btn danger" disabled={busy || !reason.trim()} onClick={() => onSave(reason)}>Cancel reservation</button><button className="btn" onClick={onCancel}>Back</button></div>
    </div>
  );
}

function RoomPicker({ mode, reservationId, active, from, to, busy, onSave, onCancel }: {
  mode: "assign" | "move"; reservationId: string; active: any; from: string; to: string; busy: boolean;
  onSave: (roomId: string | null, extra?: object) => void; onCancel: () => void;
}) {
  const [anyType, setAnyType] = useState(false);
  const [pick, setPick] = useState("");
  const [reason, setReason] = useState("");
  const [keepRate, setKeepRate] = useState(true);
  const typeFilter = mode === "assign" || !anyType ? `&roomTypeId=${active.roomTypeId}` : "";
  const rooms = useLoad<any[]>(`/available-rooms?from=${from}&to=${to}&excludeReservationId=${reservationId}${typeFilter}`);
  const chosen = rooms.data?.find((r) => r.id === pick);
  return (
    <div className="inline-form">
      {mode === "move" && <label className="check"><input type="checkbox" checked={anyType} onChange={(e) => setAnyType(e.target.checked)} /> Show other room types</label>}
      <Field label={`Free ${mode === "assign" ? active.roomTypeCode + " rooms" : "rooms"} for ${shortDate(from)} → ${shortDate(to)}`}>
        <select value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">Pick a room</option>
          {rooms.data?.filter((r) => r.id !== active.roomId).map((r) => (
            <option key={r.id} value={r.id} disabled={mode === "move" && r.serviceStatus !== "in_service"}>
              {r.number} · {r.roomTypeCode} · {r.serviceStatus !== "in_service" ? "out of order" : r.housekeepingStatus}
            </option>
          ))}
        </select>
      </Field>
      {mode === "move" && <>
        <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. AC broken" /></Field>
        {chosen && chosen.roomTypeId !== active.roomTypeId && (
          <label className="check"><input type="checkbox" checked={keepRate} onChange={(e) => setKeepRate(e.target.checked)} /> Keep the current rate (free upgrade)</label>
        )}
      </>}
      <div className="action-row">
        <button className="btn primary" disabled={busy || !pick} onClick={() => onSave(pick, mode === "move" ? { reason: reason || undefined, keepRate } : undefined)}>{mode === "assign" ? "Assign" : "Move guest"}</button>
        {mode === "assign" && active.roomId && <button className="btn" disabled={busy} onClick={() => onSave(null)}>Unassign</button>}
        <button className="btn" onClick={onCancel}>Back</button>
      </div>
    </div>
  );
}
