import { useEffect, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, useLoad, useMe, useToast } from "../ui";
import { startReservationFor } from "./ReservationEditor";

const STATUS: Record<string, string> = { confirmed: "", checked_in: "green", checked_out: "", cancelled: "red", no_show: "orange" };
const nightsOf = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/** #/guests → list · #/guests/new · #/guests/<id> → profile */
export function Guests({ sub }: { sub: string | undefined }) {
  if (sub) return <GuestProfile key={sub} id={sub === "new" ? null : sub} />;
  return <GuestList />;
}

function GuestList() {
  const { can } = useMe();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("recent");
  useEffect(() => { const h = setTimeout(() => setSearch(q.trim()), 250); return () => clearTimeout(h); }, [q]);
  const { data, error } = useLoad<any[]>(`/guests?filter=${filter}${search ? `&q=${encodeURIComponent(search)}` : ""}`);
  return (
    <>
      <PageHead eyebrow="Front desk" title="Guests" sub="Profiles, stay history and do-not-rent list."
        actions={can("guest.edit") && <a className="btn primary" href="#/guests/new"><Plus size={16} /> New guest</a>} />
      <div className="room-toolbar">
        <div className="subnav" style={{ margin: 0 }}>
          {[["recent", "Recent"], ["in_house", "In house"], ["vip", "VIP"], ["do_not_rent", "Do not rent"]].map(([k, l]) =>
            <button key={k} className={filter === k ? "active" : ""} onClick={() => setFilter(k!)}>{l}</button>)}
        </div>
        <input className="search-sm" style={{ minWidth: 260 }} placeholder="Name, phone, email or company" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      </div>
      <div className="panel">
        {!data ? <Loading error={error} /> : !data.length ? <div className="empty-note">No guests found.</div> : (
          <div className="table-wrap"><table className="data-table">
            <thead><tr><th>Guest</th><th>Phone</th><th>Email</th><th>Stays</th><th>Last stay</th><th></th></tr></thead>
            <tbody>{data.map((g) => (
              <tr key={g.id} className="clickable" onClick={() => { window.location.hash = `#/guests/${g.id}`; }}>
                <td><b>{g.lastName}, {g.firstName}</b>{g.companyName && <small className="muted" style={{ display: "block" }}>{g.companyName}</small>}</td>
                <td>{g.phone}</td><td>{g.email}</td><td>{g.stays}</td><td>{g.lastStay ?? "—"}</td>
                <td>
                  {g.inHouse && <span className="pill green">In house</span>}
                  {g.vipCode && <span className="pill violet">{g.vipCode}</span>}
                  {g.isDoNotRent && <span className="pill red">Do not rent</span>}
                  {g.source === "jonas_import" && <span className="pill">From Jonas</span>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}

function GuestProfile({ id }: { id: string | null }) {
  const { can } = useMe();
  const toast = useToast();
  const { data, error, reload } = useLoad<any>(id ? `/guests/${id}` : null);
  const lookups = useLoad<any>("/lookups");
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);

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

  const t = data?.totals;
  return (
    <>
      <PageHead eyebrow={id ? "Guest profile" : "New guest"} title={id ? `${data.guest.firstName} ${data.guest.lastName}` : "New guest"}
        sub={id ? [data.guest.inHouse ? "In house now" : null, data.guest.source === "jonas_import" ? "Imported from Jonas" : null].filter(Boolean).join(" · ") || undefined : undefined}
        actions={<>
          <a className="btn" href="#/guests">← All guests</a>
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
            <div className="table-wrap"><table className="data-table compact">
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
            </table></div>
          </div>
        )}
      </div>
    </>
  );
}
