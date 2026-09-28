/**
 * Groups & Companies.
 * - Groups hold rooms per room type per night; held rooms leave general sale
 *   until booked into the group or released after the cutoff.
 * - Rooming list: paste names to book many guests into a group at once.
 * - Company accounts: contacts, negotiated rate, direct bill, their stays.
 */
import { useMemo, useState } from "react";
import { Plus, RefreshCw, Users } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, Sheet, useDialog, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const day = (d: string | null | undefined) => (d ? new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
const short = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" });
const nightsOf = (a: string, b: string) => { const out: string[] = []; for (let d = a; d < b; ) { out.push(d); const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + 1); d = t.toISOString().slice(0, 10); } return out; };
const G_STATUS: Record<string, [string, string]> = { tentative: ["Tentative", "orange"], definite: ["Definite", "green"], cancelled: ["Cancelled", ""] };
const R_STATUS: Record<string, [string, string]> = { confirmed: ["Confirmed", "green"], checked_in: ["In house", "green"], checked_out: ["Checked out", ""], cancelled: ["Cancelled", "red"], no_show: ["No-show", "orange"], tentative: ["Tentative", "orange"] };
const pill = (m: Record<string, [string, string]>, v: string) => <span className={`pill ${m[v]?.[1] ?? ""}`}>{m[v]?.[0] ?? v}</span>;

export function Groups({ sub }: { sub?: string }) {
  const tab = sub === "companies" ? "companies" : "groups";
  return (
    <>
      <PageHead eyebrow="Sales" title="Groups & Companies" sub="Hold rooms for groups, book their guests, and keep company accounts with their own rates." />
      <nav className="subnav" aria-label="Groups and companies">
        <a href="#/groups" className={`subnav-link ${tab === "groups" ? "active" : ""}`}>Groups</a>
        <a href="#/groups/companies" className={`subnav-link ${tab === "companies" ? "active" : ""}`}>Company accounts</a>
      </nav>
      {tab === "groups" ? <GroupList /> : <CompanyList />}
    </>
  );
}

// ================================================================ Groups
function GroupList() {
  const [show, setShow] = useState("upcoming");
  const { data, error, reload } = useLoad<any[]>(`/groups?show=${show}`);
  const { can } = useMe();
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Groups</h2><span>Rooms held and booked (room nights).</span></div>
        <span className="action-row">
          <select className="select-sm" value={show} onChange={(e) => setShow(e.target.value)} aria-label="Show"><option value="upcoming">Upcoming & in house</option><option value="past">Past</option><option value="all">All</option></select>
          <button className="btn sm" onClick={reload}><RefreshCw size={14} /> Refresh</button>
          {can("reservation.modify") && <button className="btn primary sm" onClick={() => setCreating(true)}><Plus size={14} /> New group</button>}
        </span>
      </div>
      {!data ? <Loading error={error} /> : !data.length ? <div className="empty-note"><Users className="big" /> No groups yet.</div> : (
        <SmartTable id="groups-1"><table className="data-table compact">
          <thead><tr><th>Group</th><th>Dates</th><th>Company</th><th>Rate</th><th className="num">Held</th><th className="num">Booked</th><th>Pickup</th><th>Cutoff</th><th>Status</th></tr></thead>
          <tbody>{data.map((g) => {
            const pct = g.roomNightsHeld ? Math.round((g.roomNightsPickedUp / g.roomNightsHeld) * 100) : 0;
            return (
              <tr key={g.id} style={{ cursor: "pointer" }} onClick={() => setOpen(g.id)}>
                <td><b>{g.name}</b><small className="muted" style={{ display: "block" }}>{g.code} · {g.reservations} reservation{g.reservations === 1 ? "" : "s"}</small></td>
                <td>{day(g.startDate)} → {day(g.endDate)}</td><td>{g.company ?? "—"}</td><td>{g.rateCode ?? "Auto"}</td>
                <td className="num">{g.roomNightsHeld}</td><td className="num">{g.roomNightsPickedUp}</td>
                <td><div className="pickup-bar" title={`${pct}% picked up`}><span style={{ width: `${Math.min(100, pct)}%` }} /></div><small className="muted">{pct}%</small></td>
                <td>{g.releasedAt ? <span className="pill">Released</span> : day(g.cutoffDate)}</td><td>{pill(G_STATUS, g.status)}</td>
              </tr>
            );
          })}</tbody>
        </table></SmartTable>
      )}
      <Sheet open={creating} wide onClose={() => setCreating(false)}>{creating && <GroupForm onDone={(id) => { setCreating(false); reload(); if (id) setOpen(id); }} />}</Sheet>
      <Sheet open={!!open} wide onClose={() => { setOpen(null); reload(); }}>{open && <GroupDetail id={open} onChanged={reload} />}</Sheet>
    </div>
  );
}

function useRefs() {
  const companies = useLoad<any[]>("/companies");
  const rates = useLoad<any>("/rate-plans");
  const types = useLoad<any[]>("/room-types");
  return { companies: companies.data ?? [], rates: (Array.isArray(rates.data) ? rates.data : rates.data?.plans ?? []) as any[], types: (types.data ?? []).filter((t: any) => t.isActive) };
}

/** New group, or edit an existing one (name, dates, contacts, rooms held). */
function GroupForm({ g, onDone }: { g?: any; onDone: (id?: string) => void }) {
  const refs = useRefs();
  const toast = useToast();
  const { data: me } = useLoad<any>("/me");
  const today = me?.businessDate ?? new Date().toISOString().slice(0, 10);
  const [f, setF] = useState<any>(() => g ? { ...g, companyAccountId: g.companyAccountId ?? "", ratePlanId: g.ratePlanId ?? "", cutoffDate: g.cutoffDate ?? "", contactName: g.contactName ?? "", contactEmail: g.contactEmail ?? "", contactPhone: g.contactPhone ?? "", notes: g.notes ?? "" }
    : { name: "", code: "", companyAccountId: "", ratePlanId: "", startDate: "", endDate: "", cutoffDate: "", status: "definite", contactName: "", contactEmail: "", contactPhone: "", notes: "", allotment: {} });
  const [busy, setBusy] = useState(false);
  const nights = f.startDate && f.endDate && f.endDate > f.startDate ? nightsOf(f.startDate, f.endDate) : [];
  const setAll = (typeId: string, n: number) => setF({ ...f, allotment: { ...f.allotment, [typeId]: Object.fromEntries(nights.map((d) => [d, n])) } });
  const setOne = (typeId: string, d: string, n: number) => setF({ ...f, allotment: { ...f.allotment, [typeId]: { ...(f.allotment[typeId] ?? {}), [d]: n } } });
  const total = Object.values(f.allotment as Record<string, Record<string, number>>).reduce((a, m) => a + nights.reduce((x, d) => x + (m[d] ?? 0), 0), 0);
  const save = async () => {
    setBusy(true);
    try {
      const body = { name: f.name, code: f.code, companyAccountId: f.companyAccountId || null, ratePlanId: f.ratePlanId || null, startDate: f.startDate, endDate: f.endDate,
        cutoffDate: f.cutoffDate || null, status: f.status, contactName: f.contactName, contactEmail: f.contactEmail, contactPhone: f.contactPhone, notes: f.notes, allotment: f.allotment };
      const r = await api<any>(g ? "PATCH" : "POST", g ? `/groups/${g.id}` : "/groups", body);
      toast(g ? "Group saved" : `Group ${r.code} created`); onDone(r.id);
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="sheet-form">
      <h2>{g ? `Edit ${g.code}` : "New group"}</h2>
      <div className="form-grid">
        <Field label="Group name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Smith Wedding" autoFocus /></Field>
        <Field label="Code"><input value={f.code} maxLength={12} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "") })} placeholder="SMITH26" /></Field>
        <Field label="Status"><select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="tentative">Tentative</option><option value="definite">Definite</option><option value="cancelled">Cancelled</option></select></Field>
        <Field label="Company"><select value={f.companyAccountId} onChange={(e) => setF({ ...f, companyAccountId: e.target.value })}><option value="">None</option>{refs.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="First night"><input type="date" min={g ? undefined : today} value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value, endDate: f.endDate && f.endDate > e.target.value ? f.endDate : "" })} /></Field>
        <Field label="Departure"><input type="date" min={f.startDate || today} value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></Field>
        <Field label="Cutoff" hint="After this day, unbooked rooms go back on sale."><input type="date" max={f.endDate || undefined} value={f.cutoffDate} onChange={(e) => setF({ ...f, cutoffDate: e.target.value })} /></Field>
        <Field label="Rate code" hint="Blank = normal rules."><select value={f.ratePlanId} onChange={(e) => setF({ ...f, ratePlanId: e.target.value })}><option value="">Automatic</option>{refs.rates.filter((r) => r.isActive !== false).map((r) => <option key={r.id} value={r.id}>{r.code} · {r.name}</option>)}</select></Field>
        <Field label="Contact name"><input value={f.contactName} onChange={(e) => setF({ ...f, contactName: e.target.value })} /></Field>
        <Field label="Contact email"><input type="email" value={f.contactEmail} onChange={(e) => setF({ ...f, contactEmail: e.target.value })} /></Field>
        <Field label="Contact phone"><input value={f.contactPhone} onChange={(e) => setF({ ...f, contactPhone: e.target.value })} /></Field>
        <Field label="Notes" wide><input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      </div>
      <h3>Rooms held {nights.length ? <small className="muted">· {total} room night{total === 1 ? "" : "s"}</small> : null}</h3>
      {!nights.length ? <p className="muted">Pick the first night and departure to set rooms.</p> : (
        <div className="table-wrap"><table className="data-table compact allot-grid">
          <thead><tr><th>Room type</th><th className="num">Every night</th>{nights.map((d) => <th key={d} className="num">{short(d)}</th>)}</tr></thead>
          <tbody>{refs.types.map((t) => {
            const m = f.allotment[t.id] ?? {};
            const same = nights.every((d) => (m[d] ?? 0) === (m[nights[0]!] ?? 0));
            return (
              <tr key={t.id}><td><b>{t.code}</b><small className="muted" style={{ display: "block" }}>{t.roomCount} rooms</small></td>
                <td className="num"><input type="number" min={0} max={500} value={same ? (m[nights[0]!] ?? 0) : ""} placeholder="mixed" onChange={(e) => setAll(t.id, Math.max(0, Number(e.target.value) || 0))} aria-label={`${t.code} every night`} /></td>
                {nights.map((d) => <td key={d} className="num"><input type="number" min={0} max={500} value={m[d] ?? 0} onChange={(e) => setOne(t.id, d, Math.max(0, Number(e.target.value) || 0))} aria-label={`${t.code} ${d}`} /></td>)}
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
      <div className="action-row" style={{ marginTop: 14 }}>
        <button className="btn primary" disabled={busy || f.name.trim().length < 2 || f.code.length < 2 || !nights.length} onClick={save}>{busy ? "Saving…" : g ? "Save group" : "Create group"}</button>
        <button className="btn" onClick={() => onDone()}>Cancel</button>
      </div>
    </div>
  );
}

function GroupDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { data, error, reload } = useLoad<any>(`/groups/${id}`);
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [edit, setEdit] = useState(false);
  const [paste, setPaste] = useState("");
  const [typeId, setTypeId] = useState("");
  const [busy, setBusy] = useState(false);
  const names = useMemo(() => paste.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const c = l.includes(",") ? l.split(",").map((x) => x.trim()) : null; // "Last, First"
    if (c) return { lastName: c[0]!, firstName: c[1] || "" };
    const parts = l.split(/\s+/); return { firstName: parts.slice(0, -1).join(" ") || parts[0]!, lastName: parts.length > 1 ? parts[parts.length - 1]! : "" };
  }), [paste]);
  if (!data) return <Loading error={error} />;
  const g = data.group;
  if (edit) return <GroupForm g={g} onDone={() => { setEdit(false); reload(); onChanged(); }} />;
  const heldTypes = data.grid.filter((t: any) => t.nights.some((n: any) => n.held || n.booked));
  const pickType = typeId || heldTypes[0]?.id || data.grid[0]?.id || "";
  const addRooming = async () => {
    const bad = names.filter((n) => !n.firstName || !n.lastName);
    if (bad.length) { toast(`Each line needs a first and last name (${bad.length} don't)`, "error"); return; }
    setBusy(true);
    try {
      const r = await api<any>("POST", `/groups/${id}/rooming-list`, { rows: names.map((n) => ({ ...n, roomTypeId: pickType })) });
      toast(`${r.created} booked${r.failed ? `, ${r.failed} not booked: ${r.results.filter((x: any) => !x.ok).map((x: any) => `line ${x.row}: ${x.error}`).join("; ")}` : ""}`, r.failed ? "error" : undefined);
      if (r.created) setPaste("");
      reload(); onChanged();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="sheet-form">
      <h2>{g.name} {pill(G_STATUS, g.status)}</h2>
      <p className="muted">{g.code} · {day(g.startDate)} → {day(g.endDate)} · {data.nights.length} night{data.nights.length === 1 ? "" : "s"}{data.company ? ` · ${data.company.name}` : ""}{data.rate ? ` · rate ${data.rate.code}` : ""}
        {g.contactName ? ` · contact ${g.contactName}${g.contactPhone ? ` ${g.contactPhone}` : ""}` : ""}</p>
      {g.releasedAt ? <div className="info-box">Unbooked rooms were released back to sale on {new Date(g.releasedAt).toLocaleDateString()}.</div>
        : g.cutoffDate && <p className="hint">Cutoff {day(g.cutoffDate)}: unbooked rooms go back on sale the day after.</p>}
      {can("reservation.modify") && (
        <div className="action-row" style={{ margin: "10px 0 16px" }}>
          <button className="btn" onClick={() => setEdit(true)}>Edit group & rooms held</button>
          {!g.releasedAt && g.status !== "cancelled" && <button className="btn" onClick={async () => {
            if (!(await dialog.confirm({ title: "Release unbooked rooms now?", message: "Rooms held but not booked go back on sale (and to your channels). Booked guests keep their rooms.", ok: "Release rooms" }))) return;
            try { await api("POST", `/groups/${id}/release`, {}); toast("Rooms released"); reload(); onChanged(); } catch (e: any) { toast(e.message, "error"); }
          }}>Release unbooked rooms</button>}
        </div>
      )}

      <h3>Rooms: held · booked · left</h3>
      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>Type</th>{data.nights.map((d: string) => <th key={d} className="num">{short(d)}</th>)}</tr></thead>
        <tbody>{(heldTypes.length ? heldTypes : data.grid).map((t: any) => (
          <tr key={t.id}><td><b>{t.code}</b></td>{t.nights.map((n: any) => <td key={n.date} className="num">{n.held} · {n.booked} · <b className={n.left ? "" : "muted"}>{n.left}</b></td>)}</tr>
        ))}</tbody>
      </table></div>

      {can("reservation.create") && g.status !== "cancelled" && (
        <>
          <h3 style={{ marginTop: 20 }}>Add guests (rooming list)</h3>
          <p className="muted" style={{ marginTop: 0 }}>One guest per line: "First Last" or "Last, First". Each gets their own reservation for the group's dates.</p>
          <div className="form-grid">
            <Field label="Room type"><select value={pickType} onChange={(e) => setTypeId(e.target.value)}>{data.grid.map((t: any) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}</select></Field>
            <Field label={`Names (${names.length})`} wide><textarea rows={4} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"Ann Lee\nKim, Bo"} /></Field>
          </div>
          <button className="btn primary" style={{ marginTop: 10 }} disabled={busy || !names.length} onClick={addRooming}><Plus size={16} /> Book {names.length || ""} guest{names.length === 1 ? "" : "s"}</button>
        </>
      )}

      <h3 style={{ marginTop: 20 }}>Reservations ({data.rooming.length})</h3>
      {!data.rooming.length ? <p className="muted">No one booked yet.</p> : (
        <SmartTable id="groups-2"><table className="data-table compact">
          <thead><tr><th>Guest</th><th>Conf #</th><th>Type</th><th>Room</th><th>Stay</th><th>Status</th></tr></thead>
          <tbody>{data.rooming.map((r: any) => (
            <tr key={r.id}><td><a href={`#/reservations/${r.id}`}>{r.guest}</a></td><td className="mono">{r.conf}</td><td>{r.roomType ?? "—"}</td><td>{r.room ?? "—"}</td>
              <td>{day(r.arrival)} → {day(r.departure)}</td><td>{pill(R_STATUS, r.status)}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </div>
  );
}

// ================================================================ Companies
function CompanyList() {
  const { data, error, reload } = useLoad<any[]>("/companies");
  const { can } = useMe();
  const [open, setOpen] = useState<any | null>(null);
  const [q, setQ] = useState("");
  const list = (data ?? []).filter((c) => !q || `${c.name} ${c.code ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Company accounts</h2><span>Businesses that book with you. Their rate is used automatically.</span></div>
        <span className="action-row">
          <input className="search-sm" placeholder="Find company" value={q} onChange={(e) => setQ(e.target.value)} />
          {can("reservation.modify") && <button className="btn primary sm" onClick={() => setOpen({})}><Plus size={14} /> New company</button>}
        </span>
      </div>
      {!data ? <Loading error={error} /> : !list.length ? <div className="empty-note">{q ? "No match." : "No company accounts yet."}</div> : (
        <SmartTable id="groups-3"><table className="data-table compact">
          <thead><tr><th>Company</th><th>Contact</th><th>Rate</th><th>Direct bill</th><th className="num">In house</th><th className="num">Upcoming</th><th className="num">Stays</th><th>Status</th></tr></thead>
          <tbody>{list.map((c) => (
            <tr key={c.id} style={{ cursor: "pointer" }} onClick={() => setOpen(c)} className={c.isActive ? "" : "row-muted"}>
              <td><b>{c.name}</b>{c.code && <small className="muted" style={{ display: "block" }}>{c.code}</small>}</td>
              <td>{c.contactName ?? "—"}{c.billingEmail && <small className="muted" style={{ display: "block" }}>{c.billingEmail}</small>}</td>
              <td>{c.rateCode ?? "—"}</td>
              <td>{c.directBillStatus === "approved" ? <span className="pill green">Approved{c.creditLimitCents != null ? ` · ${dollars(c.creditLimitCents)}` : ""}</span> : c.directBillStatus === "suspended" ? <span className="pill red">Suspended</span> : "No"}</td>
              <td className="num">{c.inHouse}</td><td className="num">{c.upcoming}</td><td className="num">{c.stays}</td>
              <td>{c.isActive ? <span className="pill green">Active</span> : <span className="pill">Inactive</span>}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      )}
      <Sheet open={!!open} wide onClose={() => setOpen(null)}>{open && <CompanyForm c={open} onDone={() => { setOpen(null); reload(); }} />}</Sheet>
    </div>
  );
}

function CompanyForm({ c, onDone }: { c: any; onDone: () => void }) {
  const refs = useRefs();
  const toast = useToast();
  const { can } = useMe();
  const detail = useLoad<any>(c.id ? `/companies/${c.id}` : null);
  const [f, setF] = useState<any>({
    name: c.name ?? "", code: c.code ?? "", contactName: c.contactName ?? "", billingEmail: c.billingEmail ?? "", phone: c.phone ?? "", address: c.address ?? "",
    ratePlanId: c.ratePlanId ?? "", creditLimit: c.creditLimitCents != null ? (c.creditLimitCents / 100).toFixed(2) : "", directBillStatus: c.directBillStatus ?? "none",
    taxExemptId: c.taxExemptId ?? "", notes: c.notes ?? "", isActive: c.isActive ?? true,
  });
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const editable = can("reservation.modify");
  const save = async () => {
    setBusy(true);
    try {
      const limit = f.creditLimit.trim() === "" ? null : Math.round(Number(f.creditLimit.replace(/[$,\s]/g, "")) * 100);
      await api(c.id ? "PATCH" : "POST", c.id ? `/companies/${c.id}` : "/companies", {
        name: f.name, code: f.code, contactName: f.contactName, billingEmail: f.billingEmail, phone: f.phone, address: f.address, ratePlanId: f.ratePlanId || null,
        creditLimitCents: limit, directBillStatus: f.directBillStatus, taxExemptId: f.taxExemptId, notes: f.notes, isActive: f.isActive,
      });
      toast(c.id ? "Company saved" : "Company added"); onDone();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="sheet-form">
      <h2>{c.id ? c.name : "New company account"}</h2>
      <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <Field label="Company name"><input value={f.name} onChange={set("name")} autoFocus={!c.id} /></Field>
          <Field label="Code (optional)"><input value={f.code} onChange={set("code")} placeholder="ACME" /></Field>
          <Field label="Contact"><input value={f.contactName} onChange={set("contactName")} /></Field>
          <Field label="Billing email"><input type="email" value={f.billingEmail} onChange={set("billingEmail")} /></Field>
          <Field label="Phone"><input value={f.phone} onChange={set("phone")} /></Field>
          <Field label="Address" wide><input value={f.address} onChange={set("address")} /></Field>
          <Field label="Negotiated rate" hint="Used when booking for them."><select value={f.ratePlanId} onChange={set("ratePlanId")}><option value="">None</option>{refs.rates.filter((r) => r.isActive !== false).map((r) => <option key={r.id} value={r.id}>{r.code} · {r.name}</option>)}</select></Field>
          <Field label="Direct bill"><select value={f.directBillStatus} onChange={set("directBillStatus")}><option value="none">No</option><option value="approved">Approved</option><option value="suspended">Suspended</option></select></Field>
          <Field label="Credit limit (USD)"><input inputMode="decimal" value={f.creditLimit} onChange={set("creditLimit")} placeholder="None" /></Field>
          <Field label="Tax exempt ID"><input value={f.taxExemptId} onChange={set("taxExemptId")} /></Field>
          <Field label="Notes" wide><input value={f.notes} onChange={set("notes")} /></Field>
        </div>
        <label className="check" style={{ marginTop: 10 }}><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active (can be picked on bookings)</label>
      </fieldset>
      {editable && <div className="action-row" style={{ marginTop: 14 }}>
        <button className="btn primary" disabled={busy || f.name.trim().length < 2} onClick={save}>{busy ? "Saving…" : "Save"}</button>
        <button className="btn" onClick={onDone}>Cancel</button>
      </div>}
      {detail.data && (
        <>
          <h3 style={{ marginTop: 22 }}>Stays ({detail.data.stays.length})</h3>
          {!detail.data.stays.length ? <p className="muted">None yet.</p> : (
            <SmartTable id="groups-4"><table className="data-table compact">
              <thead><tr><th>Guest</th><th>Conf #</th><th>Stay</th><th>Status</th></tr></thead>
              <tbody>{detail.data.stays.map((r: any) => <tr key={r.id}><td><a href={`#/reservations/${r.id}`}>{r.guest}</a></td><td className="mono">{r.conf}</td><td>{day(r.arrival)} → {day(r.departure)}</td><td>{pill(R_STATUS, r.status)}</td></tr>)}</tbody>
            </table></SmartTable>
          )}
          {detail.data.groups.length > 0 && <>
            <h3 style={{ marginTop: 18 }}>Groups</h3>
            <ul className="plain-list">{detail.data.groups.map((g: any) => <li key={g.id}>{g.code} · {g.name} · {day(g.startDate)} → {day(g.endDate)} · {G_STATUS[g.status]?.[0]}</li>)}</ul>
          </>}
        </>
      )}
    </div>
  );
}
