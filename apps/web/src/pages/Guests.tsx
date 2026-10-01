import { useEffect, useState, type FormEvent } from "react";
import { Ban, IdCard, Plus, Search } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, useDialog, useLoad, useMe, useToast } from "../ui";
import { startReservationFor } from "./ReservationEditor";
import { GuestIds, ScanIdSheet, SignedDocs } from "./FrontDesk";
import { SmartTable } from "../smartTable";

const STATUS: Record<string, string> = { confirmed: "", checked_in: "green", checked_out: "", cancelled: "red", no_show: "orange" };
const nightsOf = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/** #/guests → list · #/guests/new · #/guests/<id> → profile */
export function Guests({ sub }: { sub: string | undefined }) {
  if (sub) return <GuestProfile key={sub} id={sub === "new" ? null : sub} />;
  return <GuestList />;
}

const GUEST_SEARCH = { firstName: "", lastName: "", conf: "" };
const MORE = {
  vip: "", arrivalFrom: "", arrivalTo: "", departureFrom: "", departureTo: "", payDueBy: "", holdType: "", paymentType: "", room: "", roomTypeId: "",
  status: "", folio: "", company: "", source: "", groupCode: "", ratePlanId: "", plate: "", taxExempt: "",
};
const RES_STATUS: Record<string, string> = { confirmed: "Reserved", checked_in: "In-House", checked_out: "Checked Out", cancelled: "Cancelled", no_show: "No-Show" };
const shortD = (d: string | null) => (d ? new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "numeric" }) : "—");

/**
 * Guest search. Nobody is listed until you search: by first name, last
 * name or confirmation, or open "More filters" for the reservation fields.
 */
function GuestList() {
  const { can } = useMe();
  const opts = useLoad<any>("/reservation-search/options");
  const [f, setF] = useState({ ...GUEST_SEARCH, ...MORE });
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState<{ kind: "guests" | "stays"; qs: string } | null>(null);
  const moreUsed = Object.keys(MORE).some((k) => (f as any)[k]);
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const run = (e?: FormEvent) => {
    e?.preventDefault();
    const filled = Object.fromEntries(Object.entries(f).filter(([, v]) => v));
    if (!Object.keys(filled).length) { setQuery(null); return; }
    // Reservation fields search stays; names / confirmation search guest profiles (also guests with no stay yet).
    setQuery(moreUsed ? { kind: "stays", qs: new URLSearchParams({ ...filled, limit: "500" }).toString() } : { kind: "guests", qs: new URLSearchParams(filled).toString() });
  };
  const quick = (filter: string) => { setF({ ...GUEST_SEARCH, ...MORE }); setQuery({ kind: "guests", qs: `filter=${filter}` }); };
  const guests = useLoad<any[]>(query?.kind === "guests" ? `/guests?${query.qs}` : null, [query]);
  const stays = useLoad<{ rows: any[]; more: boolean }>(query?.kind === "stays" ? `/reservation-search?${query.qs}` : null, [query]);
  const o = opts.data;
  const txt = (k: string, label: string) => <label className="rs-field"><span>{label}</span><input value={(f as any)[k]} onChange={set(k)} placeholder={label} /></label>;
  const dt = (k: string, label: string) => <label className="rs-field"><span>{label}</span><input type="date" value={(f as any)[k]} onChange={set(k)} /></label>;
  const sel = (k: string, label: string, list: { v: string; l: string }[]) => (
    <label className="rs-field"><span>{label}</span><select value={(f as any)[k]} onChange={set(k)}><option value="">Any</option>{list.map((x) => <option key={x.v} value={x.v}>{x.l}</option>)}</select></label>
  );
  const lk = (list: any[] | undefined, withCode = false) => (list ?? []).map((x: any) => ({ v: x.code, l: withCode ? `${x.code} · ${x.label}` : x.label }));

  return (
    <>
      <PageHead eyebrow="Front desk" title="Guests" sub="Search to find a guest. Nobody is listed until you search."
        actions={can("guest.edit") && <a className="btn primary" href="#/guests/new"><Plus size={16} /> New guest</a>} />
      <form className="panel guest-search" onSubmit={run}>
        <div className="guest-search-main">
          {txt("firstName", "First Name")}
          {txt("lastName", "Last Name")}
          {txt("conf", "Confirmation")}
          <div className="guest-search-go">
            <button className="btn rs-go" type="submit"><Search size={16} /> Search</button>
            <button className="btn" type="button" onClick={() => { setF({ ...GUEST_SEARCH, ...MORE }); setQuery(null); }}>Clear</button>
          </div>
        </div>
        <div className="guest-search-bar">
          <button type="button" className="btn-link" onClick={() => setMore(!more)} aria-expanded={more}>{more ? "▾ Fewer filters" : "▸ More filters"}{moreUsed && !more ? " (in use)" : ""}</button>
          <span className="muted">Quick lists:</span>
          <button type="button" className="btn sm" onClick={() => quick("in_house")}>In house</button>
          <button type="button" className="btn sm" onClick={() => quick("vip")}>VIP</button>
          <button type="button" className="btn sm" onClick={() => quick("do_not_rent")}>Do not rent</button>
        </div>
        {more && (
          <div className="rs-grid guest-more">
            {sel("vip", "Priority Level", lk(o?.vip))}
            {dt("arrivalFrom", "Arrival Start")}{dt("arrivalTo", "Arrival End")}
            {dt("departureFrom", "Departure Start")}{dt("departureTo", "Departure End")}
            {dt("payDueBy", "Payment Due")}
            {sel("holdType", "Hold Type", lk(o?.holdType, true))}
            {sel("paymentType", "Payment Type", lk(o?.paymentType, true))}
            {txt("room", "Room")}
            {sel("roomTypeId", "Room Type", (o?.roomTypes ?? []).map((x: any) => ({ v: x.id, l: x.code })))}
            {sel("status", "Reservation Status", [{ v: "live", l: "Reserved + In-House" }, ...Object.entries(RES_STATUS).map(([v, l]) => ({ v, l }))])}
            {txt("folio", "Folio #")}
            {txt("company", "Corporate Id")}
            {sel("source", "Corporate Profile", lk(o?.source))}
            {txt("groupCode", "Group Code")}
            {sel("ratePlanId", "Rate Code", (o?.ratePlans ?? []).map((x: any) => ({ v: x.id, l: x.code })))}
            {txt("plate", "License Plate #")}
            {sel("taxExempt", "Tax Exempt", [{ v: "yes", l: "Yes" }, { v: "no", l: "No" }])}
          </div>
        )}
      </form>
      <div className="panel">
        {!query ? <div className="empty-note">Enter a first name, last name or confirmation number, then Search.</div>
          : query.kind === "guests" ? (
            !guests.data ? <Loading error={guests.error} /> : !guests.data.length ? <div className="empty-note">No guests found.</div> : (
              <SmartTable id="guests-1"><table className="data-table">
                <thead><tr><th>Last name</th><th>First name</th><th>Phone</th><th>Email</th><th>Stays</th><th>Last stay</th><th></th></tr></thead>
                <tbody>{guests.data.map((g) => (
                  <tr key={g.id} className="clickable" onClick={() => { window.location.hash = `#/guests/${g.id}`; }}>
                    <td><b>{g.lastName}</b></td><td>{g.firstName}{g.companyName && <small className="muted" style={{ display: "block" }}>{g.companyName}</small>}</td>
                    <td>{g.phone ?? "—"}</td><td className="wrap">{g.email ?? "—"}</td><td>{g.stays}</td><td>{shortD(g.lastStay)}</td>
                    <td><GuestFlags g={g} /></td>
                  </tr>
                ))}</tbody>
              </table></SmartTable>
            )
          ) : (
            !stays.data ? <Loading error={stays.error} /> : !stays.data.rows.length ? <div className="empty-note">No guests match.</div> : (
              <SmartTable id="guests-2"><table className="data-table">
                <thead><tr><th>Last name</th><th>First name</th><th>Confirmation</th><th>Room</th><th>Check-in</th><th>Check-out</th><th>Status</th><th></th></tr></thead>
                <tbody>{stays.data.rows.map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => { window.location.hash = `#/guests/${r.guestId}`; }}>
                    <td><b>{r.lastName}</b></td><td>{r.firstName}</td><td>{r.confirmationNumber}</td>
                    <td>{r.roomNumber ?? "—"} <small className="muted">{r.roomTypeCode}</small></td>
                    <td>{shortD(r.arrivalDate)}</td><td>{shortD(r.departureDate)}</td>
                    <td><span className={`pill ${STATUS[r.status] ?? ""}`}>{RES_STATUS[r.status] ?? r.status}</span></td>
                    <td>{r.isDoNotRent && <span className="pill red">Do not rent</span>}</td>
                  </tr>
                ))}</tbody>
              </table></SmartTable>
            )
          )}
      </div>
    </>
  );
}

function GuestFlags({ g }: { g: any }) {
  return <div className="pill-row">
    {g.inHouse && <span className="pill green">In house</span>}
    {g.vipCode && <span className="pill violet">{g.vipCode}</span>}
    {g.isDoNotRent && <span className="pill red">Do not rent</span>}
    {g.source === "jonas_import" && <span className="pill">Imported</span>}
  </div>;
}

function GuestProfile({ id }: { id: string | null }) {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const { data, error, reload } = useLoad<any>(id ? `/guests/${id}` : null);
  const lookups = useLoad<any>("/lookups");
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanN, setScanN] = useState(0);

  useEffect(() => {
    if (!id) setF({ firstName: "", lastName: "", country: "US", emailOptOut: false, communicationOptIn: false, doNotShare: false, isPrivate: false, isDoNotRent: false });
    else if (data) setF({ ...data.guest, idNumber: "" });
  }, [id, data]);

  if (!f || !lookups.data || (id && !data)) return <Loading error={error ?? lookups.error} />;
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setF({ ...f, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value });
  const opts = (list: string) => [<option key="" value="">—</option>, ...lookups.data.values.filter((v: any) => v.list === list && v.isActive).map((v: any) => <option key={v.id} value={v.code}>{v.label}</option>)];

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const keys = ["firstName", "lastName", "email", "phone", "phoneType", "address", "city", "region", "postalCode", "country", "idType", "companyName", "vipCode", "notes",
      "emailOptOut", "optOutReason", "communicationOptIn", "doNotShare", "isPrivate", "dateOfBirth"];
    const body: any = Object.fromEntries(keys.map((k) => [k, f[k] === "" ? null : f[k] ?? null]));
    body.firstName = f.firstName; body.lastName = f.lastName; body.email = f.email ?? "";
    for (const b of ["emailOptOut", "communicationOptIn", "doNotShare", "isPrivate"]) body[b] = !!f[b];
    if (f.idNumber) body.idNumber = f.idNumber;
    if (can("guest.do_not_rent")) { body.isDoNotRent = !!f.isDoNotRent; body.doNotRentReason = f.isDoNotRent ? f.doNotRentReason || null : null; }
    try {
      const r = await api<any>(id ? "PATCH" : "POST", id ? `/guests/${id}` : "/guests", body);
      toast("Guest saved");
      if (!id) window.location.hash = `#/guests/${r.id}`; else reload();
    } catch (err: any) { toast(err.message, "error"); }
    finally { setBusy(false); }
  };

  const setDnr = async () => {
    const reason = await dialog.ask({
      title: `Do not rent: ${data.guest.firstName} ${data.guest.lastName}?`,
      message: "They can't be booked or checked in again, under this profile or a new one (matched by email, phone, name + birthday or ID). Staff see the reason.",
      ok: "Mark do not rent", danger: true, input: { label: "Reason (required)", placeholder: "e.g. damaged room 104, unpaid balance", multiline: true },
    });
    if (!reason) return;
    try { await api("PATCH", `/guests/${id}`, { isDoNotRent: true, doNotRentReason: reason }); toast("Marked do not rent"); reload(); }
    catch (e: any) { toast(e.message, "error"); }
  };
  const clearDnr = async () => {
    if (!(await dialog.confirm({ title: "Remove do not rent?", message: `${data.guest.firstName} ${data.guest.lastName} can be booked again. The change is recorded.`, ok: "Remove" }))) return;
    try { await api("PATCH", `/guests/${id}`, { isDoNotRent: false, doNotRentReason: null }); toast("Do not rent removed"); reload(); }
    catch (e: any) { toast(e.message, "error"); }
  };

  const t = data?.totals;
  return (
    <>
      <PageHead eyebrow={id ? "Guest profile" : "New guest"} title={id ? `${data.guest.firstName} ${data.guest.lastName}` : "New guest"}
        sub={id ? [data.guest.inHouse ? "In house now" : null, data.guest.source === "jonas_import" ? "Imported from previous PMS" : null].filter(Boolean).join(" · ") || undefined : undefined}
        actions={<>
          <a className="btn" href="#/guests">← All guests</a>
          {id && can("guest.id_scan") && <button className="btn" onClick={() => setScanOpen(true)}><IdCard size={16} /> Scan ID</button>}
          {id && can("guest.do_not_rent") && (data.guest.isDoNotRent
            ? <button className="btn" onClick={clearDnr}>Remove do not rent</button>
            : <button className="btn danger" onClick={setDnr}><Ban size={16} /> Do not rent</button>)}
          {id && can("reservation.create") && !data.guest.isDoNotRent && <button className="btn primary" onClick={() => startReservationFor(data.guest)}><Plus size={16} /> New reservation</button>}
        </>} />
      {id && data.guest.isDoNotRent && <div className="form-error" style={{ marginBottom: 14 }}>⛔ Do not rent: {data.guest.doNotRentReason}</div>}
      {t && (
        <div className="kpis">
          <div className="kpi"><div className="label">Stays</div><div className="value">{t.stays}</div></div>
          <div className="kpi"><div className="label">Nights</div><div className="value">{t.nights}</div></div>
          <div className="kpi"><div className="label">Spent</div><div className="value">{dollars(t.spentCents)}</div></div>
          <div className="kpi"><div className="label">Open balance</div><div className="value" style={{ color: t.openBalanceCents > 0 ? "var(--red)" : undefined }}>{dollars(t.openBalanceCents)}</div></div>
          <div className="kpi"><div className="label">No-shows</div><div className="value">{t.noShows}</div></div>
          <div className="kpi"><div className="label">Cancellations</div><div className="value">{t.cancellations}</div></div>
        </div>
      )}
      <div className="grid">
        <form className="panel" onSubmit={save}>
          <div className="panel-head"><h2>Profile</h2>{can("guest.edit") && <button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>}</div>
          <fieldset disabled={!can("guest.edit")} style={{ border: 0, margin: 0, padding: 0 }}>
            <div className="form-section"><div className="form-grid cols-4">
              <Field label="First name"><input value={f.firstName ?? ""} onChange={set("firstName")} required /></Field>
              <Field label="Last name"><input value={f.lastName ?? ""} onChange={set("lastName")} required /></Field>
              <Field label="Phone"><input value={f.phone ?? ""} onChange={set("phone")} /></Field>
              <Field label="Phone type"><select value={f.phoneType ?? ""} onChange={set("phoneType")}>{opts("phone_type")}</select></Field>
              <Field label="Email" wide><input type="email" value={f.email ?? ""} onChange={set("email")} /></Field>
              <Field label="Company"><input value={f.companyName ?? ""} onChange={set("companyName")} /></Field>
              <Field label="VIP"><select value={f.vipCode ?? ""} onChange={set("vipCode")}>{opts("vip")}</select></Field>
              <Field label="Address" wide><input value={f.address ?? ""} onChange={set("address")} /></Field>
              <Field label="City"><input value={f.city ?? ""} onChange={set("city")} /></Field>
              <Field label="State"><input value={f.region ?? ""} onChange={set("region")} /></Field>
              <Field label="ZIP"><input value={f.postalCode ?? ""} onChange={set("postalCode")} /></Field>
              <Field label="Country"><input value={f.country ?? ""} maxLength={2} onChange={set("country")} /></Field>
              <Field label="ID type"><select value={f.idType ?? ""} onChange={set("idType")}>{opts("id_type")}</select></Field>
              <Field label="ID number" hint="Only the last 4 are stored"><input value={f.idNumber} placeholder={f.idLast4 ? `On file ••••${f.idLast4}` : ""} onChange={set("idNumber")} autoComplete="off" /></Field>
              <Field label="Date of birth"><input type="date" value={f.dateOfBirth ?? ""} onChange={set("dateOfBirth")} /></Field>
            </div></div>
            <div className="form-section">
              <Field label="Notes (staff only)"><textarea value={f.notes ?? ""} onChange={set("notes")} /></Field>
              <div className="chk-row" style={{ marginTop: 10 }}>
                <label className="check"><input type="checkbox" checked={!!f.emailOptOut} onChange={set("emailOptOut")} /> Email opt-out</label>
                <label className="check"><input type="checkbox" checked={!!f.communicationOptIn} onChange={set("communicationOptIn")} /> Communication opt-in</label>
                <label className="check"><input type="checkbox" checked={!!f.doNotShare} onChange={set("doNotShare")} /> Do not share</label>
                <label className="check"><input type="checkbox" checked={!!f.isPrivate} onChange={set("isPrivate")} /> Private profile</label>
              </div>
            </div>
            {can("guest.do_not_rent") && (
              <div className="form-section">
                <label className="check"><input type="checkbox" checked={!!f.isDoNotRent} onChange={set("isDoNotRent")} /> <b>Do not rent</b> (blocks new bookings)</label>
                {f.isDoNotRent && <Field label="Reason"><input value={f.doNotRentReason ?? ""} onChange={set("doNotRentReason")} required /></Field>}
              </div>
            )}
          </fieldset>
        </form>
        {id && (
          <div className="panel">
            <div className="panel-head"><h2>Stays</h2><span>{data.reservations.length} reservations</span></div>
            <SmartTable id="guests-3"><table className="data-table compact">
              <thead><tr><th>Dates</th><th>Room</th><th>Status</th><th style={{ textAlign: "right" }}>Charges</th><th style={{ textAlign: "right" }}>Balance</th></tr></thead>
              <tbody>
                {!data.reservations.length && <tr><td colSpan={5} className="muted">No reservations yet.</td></tr>}
                {data.reservations.map((r: any) => (
                  <tr key={r.id} className="clickable" onClick={() => { window.location.hash = `#/reservations/${r.id}`; }}>
                    <td>{r.arrivalDate} → {r.departureDate}<small className="muted" style={{ display: "block" }}>{nightsOf(r.arrivalDate, r.departureDate)} nights · {r.confirmationNumber}{r.role !== "primary" ? " · sharing" : ""}</small></td>
                    <td>{r.room ?? "—"}</td>
                    <td><span className={`pill ${STATUS[r.status] ?? ""}`}>{r.status.replace("_", " ")}</span></td>
                    <td style={{ textAlign: "right" }}>{dollars(r.chargesCents)}</td>
                    <td style={{ textAlign: "right" }} className={r.balanceCents > 0 ? "text-due" : ""}>{dollars(r.balanceCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table></SmartTable>
          </div>
        )}
        {id && (
          <div className="panel">
            <div className="panel-head"><h2>ID on file</h2><span>Full numbers only for staff allowed to see ID details</span></div>
            <div className="panel-body"><GuestIds guestId={id} key={scanN} /></div>
            <div className="panel-head"><h2>Signed documents</h2></div>
            <div className="panel-body"><SignedDocs path={`/guests/${id}/documents`} /></div>
          </div>
        )}
      </div>
      {id && <ScanIdSheet open={scanOpen} onClose={() => setScanOpen(false)} guestId={id} onApproved={() => { setScanN((v) => v + 1); reload(); }} />}
    </>
  );
}
