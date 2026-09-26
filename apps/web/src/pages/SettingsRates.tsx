import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, Sheet, useLoad, useToast } from "../ui";

const UNIT = { night: { label: "per night", days: 1 }, week: { label: "per week", days: 7 }, month: { label: "per month (30 nights)", days: 30 } } as const;
type Unit = keyof typeof UNIT;

/** Show a nightly price in the plan's preferred unit (e.g. $57 × 7 = $399/week). */
const inUnit = (nightly: number, unit: Unit) => nightly * UNIT[unit].days;

export function RatesTab() {
  const plans = useLoad<any[]>("/rate-plans");
  const types = useLoad<any[]>("/room-types");
  const [edit, setEdit] = useState<any | null>(null);
  if (!plans.data || !types.data) return <Loading error={plans.error ?? types.error} />;
  const activeTypes = types.data.filter((t) => t.isActive);

  return (
    <>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head">
          <div><h2>Rate codes</h2><span>New reservations pick the rate automatically by number of nights. Staff can still choose another code.</span></div>
          <button className="btn" onClick={() => setEdit({ code: "", name: "", autoSelect: false, minNights: 1, maxNights: null, priceUnit: "night", sortOrder: plans.data!.length + 1, isActive: true, prices: {} })}><Plus size={16} /> New rate code</button>
        </div>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>Code</th><th>Name</th><th>Stay length</th>{activeTypes.map((t) => <th key={t.id}>{t.code}</th>)}<th></th></tr></thead>
          <tbody>{plans.data.map((p) => (
            <tr key={p.id} className={p.isActive ? "" : "row-muted"}>
              <td><b>{p.code}</b></td>
              <td>{p.name}{p.autoSelect && p.isActive && <span className="pill green">Auto</span>}{!p.isActive && <span className="pill">Off</span>}</td>
              <td>{p.autoSelect ? `${p.minNights}${p.maxNights ? `–${p.maxNights}` : "+"} nights` : "Manual only"}</td>
              {activeTypes.map((t) => {
                const c = p.prices[t.id];
                return <td key={t.id}>{c == null ? <span className="pill orange">Not set</span> : <>{dollars(inUnit(c, p.priceUnit))}<small className="muted"> {p.priceUnit === "night" ? "" : `/${p.priceUnit}`}</small>{p.priceUnit !== "night" && <small className="muted" style={{ display: "block" }}>{dollars(c)}/night</small>}</>}</td>;
              })}
              <td><button className="btn sm" onClick={() => setEdit(p)}>Edit</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      </div>
      <p className="hint">Prices apply to new bookings and to re-rated nights. Existing reservations keep the price they were booked at.</p>
      <Sheet open={!!edit} onClose={() => setEdit(null)} wide>
        {edit && <PlanForm plan={edit} types={activeTypes} onDone={() => { setEdit(null); plans.reload(); }} />}
      </Sheet>
    </>
  );
}

function PlanForm({ plan, types, onDone }: { plan: any; types: any[]; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ ...plan, maxNights: plan.maxNights ?? "" });
  const unit: Unit = f.priceUnit;
  const [prices, setPrices] = useState<Record<string, string>>(() =>
    Object.fromEntries(types.map((t) => [t.id, plan.prices[t.id] != null ? (inUnit(plan.prices[t.id], plan.priceUnit) / 100).toFixed(2) : ""])));
  const [busy, setBusy] = useState(false);

  const changeUnit = (u: Unit) => {
    // Keep the nightly price the same; show it in the new unit.
    setPrices((p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v === "" ? "" : ((Number(v) / UNIT[unit].days) * UNIT[u].days).toFixed(2)])));
    setF({ ...f, priceUnit: u });
  };

  const nightly = (v: string) => (v === "" ? null : Math.round((Number(v) * 100) / UNIT[unit].days));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = {
        code: f.code, name: f.name, autoSelect: f.autoSelect, minNights: Number(f.minNights),
        maxNights: f.maxNights === "" ? null : Number(f.maxNights), priceUnit: f.priceUnit, sortOrder: Number(f.sortOrder), isActive: f.isActive,
      };
      const saved = plan.id ? await api("PATCH", `/rate-plans/${plan.id}`, body) : await api<any>("POST", "/rate-plans", body);
      await api("PUT", `/rate-plans/${saved.id ?? plan.id}/prices`, { prices: Object.fromEntries(types.map((t) => [t.id, nightly(prices[t.id] ?? "")])) });
      toast(`${f.code} saved`);
      onDone();
    } catch (err: any) {
      toast(err.message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>{plan.id ? `Edit ${plan.code}` : "New rate code"}</h2>
      <div className="form-grid cols-2">
        <Field label="Code"><input value={f.code} disabled={plan.code === "BAR"} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} required /></Field>
        <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
      </div>
      <label className="check"><input type="checkbox" checked={f.autoSelect} onChange={(e) => setF({ ...f, autoSelect: e.target.checked })} /> Pick automatically by length of stay</label>
      {f.autoSelect && (
        <div className="form-grid cols-2">
          <Field label="From nights"><input type="number" min={1} max={365} value={f.minNights} onChange={(e) => setF({ ...f, minNights: e.target.value })} required /></Field>
          <Field label="To nights" hint="Leave empty for no upper limit"><input type="number" min={1} max={365} value={f.maxNights} onChange={(e) => setF({ ...f, maxNights: e.target.value })} /></Field>
        </div>
      )}
      <Field label="Enter prices">
        <select value={unit} onChange={(e) => changeUnit(e.target.value as Unit)}>
          {Object.entries(UNIT).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
      </Field>
      <div className="form-grid cols-2">
        {types.map((t) => {
          const c = nightly(prices[t.id] ?? "");
          return (
            <Field key={t.id} label={`${t.code} ${UNIT[unit].label}`} hint={c != null && unit !== "night" ? `= ${dollars(c)} per night` : c == null ? "Not set" : undefined}>
              <input type="number" min={0} step="0.01" value={prices[t.id] ?? ""} placeholder="Not set" onChange={(e) => setPrices({ ...prices, [t.id]: e.target.value })} />
            </Field>
          );
        })}
      </div>
      {unit !== "night" && <p className="hint">Charges post per night, so {UNIT[unit].label.split(" ")[1]} prices are split evenly across nights (rounded to the cent).</p>}
      <label className="check"><input type="checkbox" checked={f.isActive} disabled={plan.code === "BAR"} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active</label>
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

export function ListsTab() {
  const { data, error, reload } = useLoad<{ lists: Record<string, string>; values: any[] }>("/lookups");
  const toast = useToast();
  const [list, setList] = useState("source");
  const [adding, setAdding] = useState({ code: "", label: "" });
  if (!data) return <Loading error={error} />;
  const rows = data.values.filter((v) => v.list === list);

  const patch = async (id: string, body: object, msg: string) => {
    try { await api("PATCH", `/lookups/${id}`, body); toast(msg); reload(); } catch (e: any) { toast(e.message, "error"); }
  };

  return (
    <div className="roles-layout">
      <div className="panel">
        <div className="panel-head"><h2>Lists</h2></div>
        <div className="role-list">
          {Object.entries(data.lists).map(([k, label]) => (
            <button key={k} className={k === list ? "active" : ""} onClick={() => setList(k)}>{label}<small>{data.values.filter((v) => v.list === k && v.isActive).length} options</small></button>
          ))}
        </div>
      </div>
      <div className="panel">
        <div className="panel-head"><div><h2>{data.lists[list]}</h2><span>Shown in the reservation screen drop-downs. Codes can't change once used; hide an option instead.</span></div></div>
        <div className="table-wrap"><table className="data-table compact">
          <thead><tr><th>Code</th><th>Label</th><th>Shown</th></tr></thead>
          <tbody>{rows.map((v) => (
            <tr key={v.id} className={v.isActive ? "" : "row-muted"}>
              <td><b>{v.code}</b></td>
              <td><input className="search-sm" defaultValue={v.label} onBlur={(e) => e.target.value.trim() && e.target.value !== v.label && patch(v.id, { label: e.target.value.trim() }, "Label saved")} /></td>
              <td><input type="checkbox" checked={v.isActive} onChange={(e) => patch(v.id, { isActive: e.target.checked }, e.target.checked ? "Shown" : "Hidden")} /></td>
            </tr>
          ))}</tbody>
        </table></div>
        <form className="panel-body" style={{ display: "flex", gap: 8, flexWrap: "wrap" }} onSubmit={async (e) => {
          e.preventDefault();
          try { await api("POST", "/lookups", { list, ...adding }); toast("Added"); setAdding({ code: "", label: "" }); reload(); } catch (err: any) { toast(err.message, "error"); }
        }}>
          <input className="search-sm" placeholder="Code" value={adding.code} onChange={(e) => setAdding({ ...adding, code: e.target.value })} required maxLength={20} />
          <input className="search-sm" placeholder="Label" value={adding.label} onChange={(e) => setAdding({ ...adding, label: e.target.value })} required />
          <button className="btn sm"><Plus size={16} /> Add</button>
        </form>
      </div>
    </div>
  );
}
