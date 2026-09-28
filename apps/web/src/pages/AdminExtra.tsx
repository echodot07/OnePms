/**
 * Administration screens: option sections (defaults, credit cards, shift
 * close, taxes, fiscal calendar, exchange rates), department codes,
 * CRS / central reservations, housekeeping and night audit settings.
 *
 * Every screen says where the setting is used, or that it isn't yet.
 */
import { useState, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, Sheet, Switch, useLoad, useMe, useToast } from "../ui";
import { ListsTab } from "./SettingsRates";
import { SmartTable } from "../smartTable";

function Panel({ title, sub, children, actions }: { title: ReactNode; sub?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-head"><div><h2>{title}</h2>{sub && <span>{sub}</span>}</div>{actions}</div>
      {children}
    </div>
  );
}

export function NotConnected({ what, need }: { what: string; need: string }) {
  return <div className="info-box warn-box"><span className="pill">Not connected</span> <b>{what}</b> isn't connected yet. {need}</div>;
}

// ================================================================ Option sections
function useSection(key: string) {
  const all = useLoad<any>("/admin-settings");
  const toast = useToast();
  const { can } = useMe();
  const save = async (values: object) => {
    try { await api("PUT", `/admin-settings/${key}`, values); toast("Saved"); all.reload(); return true; } catch (e: any) { toast(e.message, "error"); return false; }
  };
  return { s: all.data?.[key], error: all.error, save, canEdit: can("settings.property") };
}

export function DefaultsTab() {
  const { s, error, save, canEdit } = useSection("defaults");
  const lk = useLoad<{ values: any[] }>("/lookups");
  const [f, setF] = useState<any>(null);
  if (!s || !lk.data) return <Loading error={error ?? lk.error} />;
  const v = f ?? s.values;
  const opts = (list: string) => [<option key="" value="">—</option>, ...lk.data!.values.filter((x) => x.list === list && x.isActive).map((x) => <option key={x.id} value={x.code}>{x.label}</option>)];
  const sel = (k: string, label: string, list: string) => <Field label={label}><select value={v[k]} onChange={(e) => setF({ ...v, [k]: e.target.value })}>{opts(list)}</select></Field>;
  return (
    <>
    <Panel title={s.label} sub={s.usedBy} actions={canEdit && <button className="btn primary" disabled={!f} onClick={async () => { if (await save({ ...v, adults: Number(v.adults) })) setF(null); }}>Save</button>}>
      <fieldset disabled={!canEdit} className="form-section" style={{ border: 0 }}><div className="form-grid">
        {sel("sourceCode", "Source (reservations)", "source")}
        {sel("walkInSourceCode", "Source (walk-ins)", "source")}
        {sel("marketCode", "Market", "market")}
        {sel("guaranteeType", "Hold type", "hold_type")}
        {sel("paymentType", "Pay by", "payment_type")}
        <Field label="Adults"><input type="number" min={1} max={12} value={v.adults} onChange={(e) => setF({ ...v, adults: e.target.value })} /></Field>
      </div></fieldset>
    </Panel>
    <CheckInPayment />
    </>
  );
}

/** Owner's rule: how much must be paid before a guest can check in. */
function CheckInPayment() {
  const { s, error, save, canEdit } = useSection("checkIn");
  const [pct, setPct] = useState<string | null>(null);
  if (!s) return <Loading error={error} />;
  const v = pct ?? String(s.values.minPaymentPercent);
  return (
    <Panel title={s.label} sub={s.usedBy} actions={canEdit && <button className="btn primary" disabled={pct == null} onClick={async () => { if (await save({ minPaymentPercent: Math.round(Number(v)) })) setPct(null); }}>Save</button>}>
      <fieldset disabled={!canEdit} className="form-section" style={{ border: 0 }}>
        <div className="form-grid"><Field label="Paid before check-in (%)" hint={Number(v) ? `Now: ${s.values.minPaymentPercent}% of the first stay period (with tax).` : "0 = guests can check in without paying first."}>
          <input type="number" min={0} max={100} step={5} value={v} onChange={(e) => setPct(e.target.value)} />
        </Field></div>
      </fieldset>
    </Panel>
  );
}

const BRANDS: [string, string][] = [["VISA", "Visa"], ["MC", "Mastercard"], ["AMEX", "American Express"], ["DISC", "Discover"]];
export function CreditCardTab() {
  const { s, error, save, canEdit } = useSection("creditCard");
  const [f, setF] = useState<string[] | null>(null);
  if (!s) return <Loading error={error} />;
  const v = f ?? s.values.acceptedBrands;
  return (
    <>
      <Panel title={s.label} sub={s.usedBy} actions={canEdit && <button className="btn primary" disabled={!f} onClick={async () => { if (await save({ acceptedBrands: v })) setF(null); }}>Save</button>}>
        <fieldset disabled={!canEdit} className="form-section" style={{ border: 0 }}>
          <b>Accepted cards</b>
          <div className="chk-row">{BRANDS.map(([k, l]) => <label key={k} className="check"><input type="checkbox" checked={v.includes(k)} onChange={(e) => setF(e.target.checked ? [...v, k] : v.filter((x: string) => x !== k))} /> {l}</label>)}</div>
        </fieldset>
      </Panel>
      <Panel title="Card processor · Shift4" sub="Not Shift4-certified yet">
        <div className="form-section">
          <p>Shift4 is set up in <a href="#/settings/shift4/connection"><b>Integrations → Shift4</b></a>: environment (MOCK / CERTIFICATION / PRODUCTION), merchant Access Token, terminals, payments, test center and certification.</p>
          <p className="hint">OnePMS never stores full card numbers, CVV, track or PIN data: only Shift4's token (encrypted), the brand and last 4.</p>
        </div>
      </Panel>
    </>
  );
}

export function AccountingOptionsTab() {
  const shift = useSection("shiftClose");
  const taxes = useSection("taxes");
  const fiscal = useSection("fiscal");
  const [sf, setSf] = useState<any>(null);
  const [ff, setFf] = useState<number | null>(null);
  if (!shift.s || !taxes.s || !fiscal.s) return <Loading error={shift.error} />;
  const sv = sf ?? { ...shift.s.values, toleranceDollars: (shift.s.values.toleranceCents / 100).toFixed(2) };
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return (
    <>
      <Panel title={taxes.s.label} sub={taxes.s.usedBy}>
        <div className="form-section switch-row">
          <Switch label="Auto-adjust taxes" on={taxes.s.values.autoAdjustTaxes} disabled={!taxes.canEdit} onChange={(v) => taxes.save({ autoAdjustTaxes: v })} />
          <div><b>{taxes.s.values.autoAdjustTaxes ? "On" : "Off"}</b><small>{taxes.s.values.autoAdjustTaxes ? "A room adjustment also takes its share of tax off." : "Room adjustments leave the tax; reverse tax lines by hand."}</small></div>
        </div>
      </Panel>
      <Panel title={shift.s.label} sub={shift.s.usedBy} actions={shift.canEdit && <button className="btn primary" disabled={!sf} onClick={async () => { if (await shift.save({ toleranceCents: Math.round(Number(sv.toleranceDollars) * 100), requireNoteForAnyDifference: sv.requireNoteForAnyDifference, requireOpenDrawer: sv.requireOpenDrawer })) setSf(null); }}>Save</button>}>
        <fieldset disabled={!shift.canEdit} className="form-section" style={{ border: 0 }}>
          <div className="form-grid"><Field label="Over/short a clerk may close ($)" hint={`Now ${dollars(shift.s.values.toleranceCents)}. Above this a manager must close the drawer.`}><input type="number" min={0} max={100} step="0.01" value={sv.toleranceDollars} onChange={(e) => setSf({ ...sv, toleranceDollars: e.target.value })} /></Field>
            <Field label="Make staff open a drawer" hint="For staff who take cash. They can't use OnePMS until their drawer is open.">
              <select value={sv.requireOpenDrawer} onChange={(e) => setSf({ ...sv, requireOpenDrawer: e.target.value })}>
                <option value="after_audit">After night audit (new business day)</option>
                <option value="always">Always, whenever their drawer is closed</option>
                <option value="off">Off</option>
              </select>
            </Field></div>
          <label className="check"><input type="checkbox" checked={sv.requireNoteForAnyDifference} onChange={(e) => setSf({ ...sv, requireNoteForAnyDifference: e.target.checked })} /> Require a note for any difference</label>
        </fieldset>
      </Panel>
      <Panel title={fiscal.s.label} sub={fiscal.s.usedBy} actions={fiscal.canEdit && <button className="btn primary" disabled={ff == null} onClick={async () => { if (await fiscal.save({ yearStartMonth: ff })) setFf(null); }}>Save</button>}>
        <fieldset disabled={!fiscal.canEdit} className="form-section" style={{ border: 0 }}>
          <div className="form-grid"><Field label="Fiscal year starts in"><select value={ff ?? fiscal.s.values.yearStartMonth} onChange={(e) => setFf(Number(e.target.value))}>{months.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select></Field></div>
          <p className="hint">Periods are calendar months.</p>
        </fieldset>
      </Panel>
      <ExchangeRates />
      <ListsTab only={["tax_exempt_reason"]} note="Offered when a stay is made tax exempt." />
    </>
  );
}

function ExchangeRates() {
  const { s, save, canEdit, error } = useSection("exchangeRates");
  const [rows, setRows] = useState<any[] | null>(null);
  if (!s) return <Loading error={error} />;
  const v = rows ?? s.values.rates;
  return (
    <Panel title={s.label} sub={s.usedBy} actions={canEdit && <button className="btn primary" disabled={!rows} onClick={async () => { if (await save({ rates: v.map((r: any) => ({ ...r, currency: r.currency.toUpperCase(), perUsd: Number(r.perUsd) })) })) setRows(null); }}>Save</button>}>
      <div className="form-section">
        {!v.length && <p className="muted">No rates saved.</p>}
        {v.map((r: any, i: number) => (
          <div key={i} className="rx-inline" style={{ marginBottom: 8 }}>
            <input placeholder="CAD" maxLength={3} value={r.currency} onChange={(e) => setRows(v.map((x: any, j: number) => (j === i ? { ...x, currency: e.target.value } : x)))} />
            <input type="number" step="0.0001" placeholder="per 1 USD" value={r.perUsd} onChange={(e) => setRows(v.map((x: any, j: number) => (j === i ? { ...x, perUsd: e.target.value } : x)))} />
            <input type="date" value={r.effectiveFrom} onChange={(e) => setRows(v.map((x: any, j: number) => (j === i ? { ...x, effectiveFrom: e.target.value } : x)))} />
            {canEdit && <button className="btn sm" onClick={() => setRows(v.filter((_: any, j: number) => j !== i))} aria-label="Remove"><Trash2 size={14} /></button>}
          </div>
        ))}
        {canEdit && <button className="btn sm" onClick={() => setRows([...v, { currency: "", perUsd: "", effectiveFrom: new Date().toISOString().slice(0, 10) }])}><Plus size={14} /> Add rate</button>}
      </div>
    </Panel>
  );
}

// ================================================================ Department codes
export function DepartmentCodesTab() {
  const { can } = useMe();
  const d = useLoad<any>("/transaction-codes");
  const [edit, setEdit] = useState<any | null>(null);
  if (!d.data) return <Loading error={d.error} />;
  const acct = (id: string) => d.data.accounts.find((a: any) => a.id === id);
  return (
    <>
      <Panel title="Department (transaction) codes" sub="Every folio line uses one. Room, tax and payment codes are built in; you can add fees."
        actions={can("settings.property") && <button className="btn" onClick={() => setEdit({ code: "", name: "", category: "fee", userPostable: true, defaultAmountCents: null, isActive: true, debitAccountId: d.data.accounts.find((a: any) => a.type === "asset")?.id, creditAccountId: d.data.accounts.find((a: any) => a.type === "revenue")?.id })}><Plus size={16} /> New fee code</button>}>
        <SmartTable id="adminextra-1"><table className="data-table compact">
          <thead><tr><th>Code</th><th>Name</th><th>Group</th><th>Staff can post</th><th className="r">Default</th><th>Debit</th><th>Credit</th><th></th></tr></thead>
          <tbody>{d.data.codes.map((c: any) => (
            <tr key={c.id} className={c.isActive ? "" : "row-muted"}>
              <td><b>{c.code}</b></td><td>{c.name}</td><td>{c.category}</td><td>{c.userPostable ? "Yes" : ""}</td><td className="r">{dollars(c.defaultAmountCents)}</td>
              <td>{acct(c.debitAccountId)?.code} <small className="muted">{acct(c.debitAccountId)?.name}</small></td>
              <td>{acct(c.creditAccountId)?.code} <small className="muted">{acct(c.creditAccountId)?.name}</small></td>
              <td>{can("settings.property") && <button className="btn sm" onClick={() => setEdit(c)}>Edit</button>}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </Panel>
      <ListsTab only={["accounting_group"]} note="Groups used to organize department codes on reports." />
      <Sheet open={!!edit} onClose={() => setEdit(null)}>{edit && <CodeForm c={edit} accounts={d.data.accounts} onDone={() => { setEdit(null); d.reload(); }} />}</Sheet>
    </>
  );
}

function CodeForm({ c, accounts, onDone }: { c: any; accounts: any[]; onDone: () => void }) {
  const toast = useToast();
  const builtIn = c.id && !["fee", "incidental"].includes(c.category);
  const [f, setF] = useState({ ...c, dollars: c.defaultAmountCents == null ? "" : (c.defaultAmountCents / 100).toFixed(2) });
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body: any = builtIn ? { name: f.name } : { name: f.name, category: f.category, userPostable: f.userPostable, defaultAmountCents: f.dollars === "" ? null : Math.round(Number(f.dollars) * 100), isActive: f.isActive, debitAccountId: f.debitAccountId, creditAccountId: f.creditAccountId };
    try { if (c.id) await api("PATCH", `/transaction-codes/${c.id}`, body); else await api("POST", "/transaction-codes", { ...body, code: f.code }); toast("Code saved"); onDone(); } catch (err: any) { toast(err.message, "error"); }
  };
  const acctSel = (k: string) => <select value={f[k]} disabled={builtIn} onChange={(e) => setF({ ...f, [k]: e.target.value })}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select>;
  return (
    <form className="sheet-form" onSubmit={submit}>
      <h2>{c.id ? `Edit ${c.code}` : "New fee code"}</h2>
      {builtIn && <div className="info-box">Built-in {c.category} code: only the name can change, so postings and the accounting journal stay correct.</div>}
      {!c.id && <Field label="Code"><input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} required /></Field>}
      <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
      {!builtIn && <>
        <Field label="Group"><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}><option value="fee">Fee</option><option value="incidental">Incidental</option></select></Field>
        <Field label="Default amount ($)"><input type="number" min={0} step="0.01" value={f.dollars} onChange={(e) => setF({ ...f, dollars: e.target.value })} /></Field>
        <Field label="Debit account">{acctSel("debitAccountId")}</Field>
        <Field label="Credit account">{acctSel("creditAccountId")}</Field>
        <label className="check"><input type="checkbox" checked={f.userPostable} onChange={(e) => setF({ ...f, userPostable: e.target.checked })} /> Staff can post it from the folio</label>
        <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> In use</label>
      </>}
      <button className="btn primary block">Save</button>
    </form>
  );
}

export function LoyaltyTab() {
  return (
    <>
      <div className="info-box">Loyalty programs and travel-agency (ARC/IATA) partners are kept as lists for now, so staff can record them on reservations. Points and commissions aren't calculated.</div>
      <ListsTab only={["loyalty_program", "arc_partner"]} note="Recorded on reservations." />
    </>
  );
}

// ================================================================ Housekeeping
const HK_STATUSES: [string, string][] = [["dirty", "Needs cleaning (after check-out or stayover due)"], ["in_progress", "Being cleaned"], ["clean", "Cleaned, waiting for inspection"], ["inspected", "Inspected, ready to sell"]];
export function HousekeepingAdminTab() {
  const { can } = useMe();
  const toast = useToast();
  const prop = useLoad<any>("/property");
  const [days, setDays] = useState<string | null>(null);
  if (!prop.data) return <Loading error={prop.error} />;
  return (
    <>
      <Panel title="Housekeeping statuses" sub="Built in; room rack, check-in and reports rely on them.">
        <div className="table-wrap"><table className="data-table compact"><tbody>{HK_STATUSES.map(([k, l]) => <tr key={k}><td><b>{k.replace("_", " ")}</b></td><td>{l}</td></tr>)}</tbody></table></div>
        <p className="hint" style={{ margin: "8px 20px 14px" }}>Out of order / out of service is set per room with a reason (Maintenance).</p>
      </Panel>
      <Panel title="Housekeeping settings" actions={can("settings.property") && <button className="btn primary" disabled={days == null} onClick={async () => {
        try { await api("PATCH", "/property", { stayoverServiceDays: Number(days) }); toast("Saved"); setDays(null); prop.reload(); } catch (e: any) { toast(e.message, "error"); }
      }}>Save</button>}>
        <div className="form-section"><div className="form-grid">
          <Field label="Stayover cleaning (nights)" hint="7 = clean every 7th night. Used for the daily housekeeping board."><input type="number" min={1} max={30} disabled={!can("settings.property")} value={days ?? prop.data.stayoverServiceDays} onChange={(e) => setDays(e.target.value)} /></Field>
        </div></div>
      </Panel>
      <ListsTab only={["hk_zone", "hk_plan", "common_area"]} note="Used on the housekeeping board." />
    </>
  );
}

// ================================================================ Night audit settings
export function NightAuditSettingsTab() {
  const { can } = useMe();
  const toast = useToast();
  const prop = useLoad<any>("/property");
  const iface = useLoad<any>("/interfaces");
  const [f, setF] = useState<any>(null);
  if (!prop.data || !iface.data) return <Loading error={prop.error ?? iface.error} />;
  const v = f ?? { nightAuditTime: prop.data.nightAuditTime, autoCloseEnabled: prop.data.autoCloseEnabled, autoNoShow: prop.data.autoNoShow, closeBatch: iface.data.settlement.settings.closeBatchAtNightAudit };
  const save = async () => {
    try {
      await api("PATCH", "/property", { nightAuditTime: v.nightAuditTime, autoCloseEnabled: v.autoCloseEnabled, autoNoShow: v.autoNoShow });
      if (v.closeBatch !== iface.data.settlement.settings.closeBatchAtNightAudit) await api("PUT", "/interfaces/settlement", { settings: { ...iface.data.settlement.settings, closeBatchAtNightAudit: v.closeBatch } });
      toast("Night audit settings saved"); setF(null); prop.reload(); iface.reload();
    } catch (e: any) { toast(e.message, "error"); }
  };
  return (
    <Panel title="Night audit settings" sub={`Runs in hotel time (${prop.data.timezone}). All 20 audit reports are archived when the day closes.`} actions={can("settings.property") && <button className="btn primary" disabled={!f} onClick={save}>Save</button>}>
      <fieldset disabled={!can("settings.property")} className="form-section" style={{ border: 0 }}>
        <div className="form-grid"><Field label="Close the day at"><input type="time" value={v.nightAuditTime} onChange={(e) => setF({ ...v, nightAuditTime: e.target.value })} /></Field></div>
        <label className="check"><input type="checkbox" checked={v.autoCloseEnabled} onChange={(e) => setF({ ...v, autoCloseEnabled: e.target.checked })} /> Close the day automatically</label>

        <label className="check"><input type="checkbox" checked={v.closeBatch} onChange={(e) => setF({ ...v, closeBatch: e.target.checked })} /> Close the card batch at night audit</label>
        <p className="hint">Close day always runs, nothing blocks it: arrivals not checked in become no-shows (sent to the CRS / OTAs), guests who didn't check out stay one more night, and open cash drawers are closed marked "not counted". Who receives the emailed report, and which reports, is set in Email configuration.</p>
      </fieldset>
    </Panel>
  );
}
