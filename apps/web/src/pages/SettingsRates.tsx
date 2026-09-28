import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, Sheet, useLoad, useToast } from "../ui";
import { SmartTable } from "../smartTable";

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
          <div><h2>Rate codes</h2><span>New reservations pick the rate automatically by number of nights. Expedia and Booking.com rates follow your nightly, weekly and monthly rates: change yours and theirs change too (sent to the CRS).</span></div>
          <button className="btn" onClick={() => setEdit({ code: "", name: "", autoSelect: false, minNights: 1, maxNights: null, priceUnit: "night", sortOrder: plans.data!.length + 1, isActive: true, prices: {} })}><Plus size={16} /> New rate code</button>
        </div>
        <SmartTable id="settingsrates-1"><table className="data-table">
          <thead><tr><th>Code</th><th>Name</th><th>Stay length</th>{activeTypes.map((t) => <th key={t.id}>{t.code}</th>)}<th></th></tr></thead>
          <tbody>{plans.data.map((p) => (
            <tr key={p.id} className={p.isActive ? "" : "row-muted"}>
              <td><b>{p.code}</b></td>
              <td>{p.name}{p.autoSelect && p.isActive && <span className="pill green">Auto</span>}{!p.isActive && <span className="pill">Off</span>}</td>
              <td>{p.parentCode ? <span className="pill violet" title="Prices follow this rate automatically">Follows {p.parentCode}{linkText(p)}</span>
                : p.autoSelect ? `${p.minNights}${p.maxNights ? `–${p.maxNights}` : "+"} nights` : "Manual only"}</td>
              {activeTypes.map((t) => {
                const c = p.prices[t.id];
                return <td key={t.id}>{c == null ? <span className="pill orange">Not set</span> : <>{dollars(inUnit(c, p.priceUnit))}<small className="muted"> {p.priceUnit === "night" ? "" : `/${p.priceUnit}`}</small>{p.priceUnit !== "night" && <small className="muted" style={{ display: "block" }}>{dollars(c)}/night</small>}</>}</td>;
              })}
              <td><button className="btn sm" onClick={() => setEdit(p)}>Edit</button></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </div>
      <p className="hint">Prices apply to new bookings and to re-rated nights. Existing reservations keep the price they were booked at.</p>
      <Sheet open={!!edit} onClose={() => setEdit(null)} wide>
        {edit && <PlanForm plan={edit} types={activeTypes} allPlans={plans.data} onDone={() => { setEdit(null); plans.reload(); }} />}
      </Sheet>
    </>
  );
}

const linkText = (p: any) => `${p.derivedPercent ? ` ${p.derivedPercent > 0 ? "+" : ""}${p.derivedPercent}%` : ""}${p.derivedAmountCents ? ` ${p.derivedAmountCents > 0 ? "+" : "−"}${dollars(Math.abs(p.derivedAmountCents))}` : ""}`;

function PlanForm({ plan, types, allPlans, onDone }: { plan: any; types: any[]; allPlans: any[]; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ ...plan, maxNights: plan.maxNights ?? "", derivedPercent: plan.derivedPercent ?? 0, derivedAmount: plan.derivedAmountCents ? (plan.derivedAmountCents / 100).toFixed(2) : "0" });
  const following = !!f.parentRatePlanId;
  const parents = allPlans.filter((p) => !p.parentRatePlanId && p.id !== plan.id);
  const parent = parents.find((p) => p.id === f.parentRatePlanId);
  const derive = (c: number) => Math.max(0, Math.round((c * (100 + Number(f.derivedPercent || 0))) / 100) + Math.round(Number(f.derivedAmount || 0) * 100));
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
        parentRatePlanId: f.parentRatePlanId || null,
        derivedPercent: following ? Number(f.derivedPercent || 0) : null, derivedAmountCents: following ? Math.round(Number(f.derivedAmount || 0) * 100) : null,
      };
      const saved = plan.id ? await api("PATCH", `/rate-plans/${plan.id}`, body) : await api<any>("POST", "/rate-plans", body);
      // A linked rate has no prices of its own.
      if (!following) await api("PUT", `/rate-plans/${saved.id ?? plan.id}/prices`, { prices: Object.fromEntries(types.map((t) => [t.id, nightly(prices[t.id] ?? "")])) });
      toast(plan.parentRatePlanId && !following ? `${f.code} saved. It now has its own prices and no longer follows another rate.` : `${f.code} saved`);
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
      <Field label="Prices">
        <select value={f.parentRatePlanId ?? ""} disabled={plan.code === "BAR"} onChange={(e) => setF({ ...f, parentRatePlanId: e.target.value || null })}>
          <option value="">{plan.parentRatePlanId ? "Own prices: type them below (stops following)" : "Own prices (typed below)"}</option>
          {parents.map((p) => <option key={p.id} value={p.id}>Follow {p.code} · {p.name}</option>)}
        </select>
      </Field>
      {following && parent && (
        <>
          <div className="form-grid cols-2">
            <Field label={`Adjust from ${parent.code} (%)`} hint="e.g. 15 = 15% more (to cover commission), -10 = 10% less"><input type="number" min={-90} max={500} step={1} value={f.derivedPercent} onChange={(e) => setF({ ...f, derivedPercent: e.target.value })} /></Field>
            <Field label="Then add (USD per night)" hint="Optional, can be negative"><input type="number" step="0.01" value={f.derivedAmount} onChange={(e) => setF({ ...f, derivedAmount: e.target.value })} /></Field>
          </div>
          <div className="table-wrap"><table className="data-table compact">
            <thead><tr><th>Room type</th><th>{parent.code}</th><th>{f.code || "This rate"}</th></tr></thead>
            <tbody>{types.map((t) => {
              const c = parent.prices[t.id];
              return <tr key={t.id}><td>{t.code}</td><td>{c == null ? "Not set" : dollars(inUnit(c, parent.priceUnit))}</td><td><b>{c == null ? "—" : dollars(inUnit(derive(c), parent.priceUnit))}</b>{parent.priceUnit !== "night" && <small className="muted"> /{parent.priceUnit}</small>}</td></tr>;
            })}</tbody>
          </table></div>
          <p className="hint">When {parent.code}'s prices change (standard or by date), this rate changes with them and the change is queued for the CRS.</p>
        </>
      )}
      {!following && <>
      {plan.parentRatePlanId && <div className="info-box warn-box">{f.code} will stop following {allPlans.find((p) => p.id === plan.parentRatePlanId)?.code ?? "its original rate"}. Its current prices are filled in below; change any of them. From now on it changes only when you change it.</div>}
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
      </>}
      <label className="check"><input type="checkbox" checked={f.isActive} disabled={plan.code === "BAR"} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active</label>
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

/** only: show just these lists (Administration groups them by area). */
export function ListsTab({ only, note }: { only?: string[]; note?: string } = {}) {
  const { data, error, reload } = useLoad<{ lists: Record<string, string>; values: any[] }>("/lookups");
  const toast = useToast();
  const [picked, setList] = useState<string | null>(null);
  const [adding, setAdding] = useState({ code: "", label: "" });
  if (!data) return <Loading error={error} />;
  const lists = Object.fromEntries(Object.entries(data.lists).filter(([k]) => !only || only.includes(k)));
  const list = picked && lists[picked] ? picked : Object.keys(lists)[0] ?? "source";
  const rows = data.values.filter((v) => v.list === list);

  const patch = async (id: string, body: object, msg: string) => {
    try { await api("PATCH", `/lookups/${id}`, body); toast(msg); reload(); } catch (e: any) { toast(e.message, "error"); }
  };

  return (
    <div className="roles-layout">
      <div className="panel">
        <div className="panel-head"><h2>Lists</h2></div>
        <div className="role-list">
          {Object.entries(lists).map(([k, label]) => (
            <button key={k} className={k === list ? "active" : ""} onClick={() => setList(k)}>{label}<small>{data.values.filter((v) => v.list === k && v.isActive).length} options</small></button>
          ))}
        </div>
      </div>
      <div className="panel">
        <div className="panel-head"><div><h2>{data.lists[list]}</h2><span>{note ?? "Shown in the reservation screen drop-downs."} Codes can't change once used; hide an option instead.</span></div></div>
        <SmartTable id="settingsrates-2"><table className="data-table compact">
          <thead><tr><th>Code</th><th>Label</th><th>Shown</th></tr></thead>
          <tbody>{rows.map((v) => (
            <tr key={v.id} className={v.isActive ? "" : "row-muted"}>
              <td><b>{v.code}</b></td>
              <td><input className="search-sm" defaultValue={v.label} onBlur={(e) => e.target.value.trim() && e.target.value !== v.label && patch(v.id, { label: e.target.value.trim() }, "Label saved")} /></td>
              <td><input type="checkbox" checked={v.isActive} onChange={(e) => patch(v.id, { isActive: e.target.checked }, e.target.checked ? "Shown" : "Hidden")} /></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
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
