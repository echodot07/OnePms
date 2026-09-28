/**
 * Revenue: price suggestions per room type per night from the hotel's own
 * rules (how full, booking pace, last minute, floor/ceiling). Tick and accept;
 * nothing changes on its own.
 */
import { useState } from "react";
import { Check, RefreshCw, Settings2 } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, Sheet, useLoad, useMe, useToast } from "../ui";
import { MarketPanel } from "./RevenueMarket";
import { SmartTable } from "../smartTable";

const day = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const k = (date: string, typeId: string) => `${date}|${typeId}`;

export function Revenue() {
  const [days, setDays] = useState(30);
  const { data, error, reload } = useLoad<any>(`/revenue/suggestions?days=${days}`);
  const { can } = useMe();
  const toast = useToast();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  if (!data) return <><PageHead eyebrow="Revenue" title="Revenue management" /><Loading error={error} /></>;
  const shown = data.days.flatMap((d: any) => d.types.filter((t: any) => t.show).map((t: any) => ({ date: d.date, ...t })));
  const editable = can("rate.edit");
  const accept = async () => {
    const items = shown.filter((t: any) => picked.has(k(t.date, t.roomTypeId))).map((t: any) => ({ date: t.date, roomTypeId: t.roomTypeId, amountCents: t.suggestedCents }));
    if (!items.length) return;
    setBusy(true);
    try { await api("POST", "/revenue/apply", { items }); toast(`${items.length} price${items.length === 1 ? "" : "s"} updated and sent to SHR`); setPicked(new Set()); reload(); }
    catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const up = shown.filter((t: any) => t.changePercent > 0).length, down = shown.length - up;
  return (
    <>
      <PageHead eyebrow="Revenue" title="Revenue management" sub={`Suggested ${data.rateCode} prices from your rules. Nothing changes until you accept.`}
        actions={<span className="action-row">
          <select className="select-sm" value={days} onChange={(e) => { setDays(Number(e.target.value)); setPicked(new Set()); }} aria-label="How far ahead"><option value={14}>Next 14 days</option><option value={30}>Next 30 days</option><option value={60}>Next 60 days</option><option value={90}>Next 90 days</option></select>
          <button className="btn" onClick={reload}><RefreshCw size={16} /> Refresh</button>
          {can("settings.property") && <button className="btn" onClick={() => setSettings(true)}><Settings2 size={16} /> Rules</button>}
        </span>} />
      <div className="kpis report-kpis" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", marginBottom: 16 }}>
        <div className="kpi"><div className="label">Suggestions</div><div className="value">{shown.length}</div></div>
        <div className="kpi"><div className="label">Raise price</div><div className="value">{up}</div></div>
        <div className="kpi"><div className="label">Lower price</div><div className="value">{down}</div></div>
        <div className="kpi"><div className="label">Avg. occupancy</div><div className="value">{Math.round(data.days.reduce((a: number, d: any) => a + d.occupancy, 0) / Math.max(1, data.days.length))}%</div></div>
      </div>
      <div className="panel">
        <div className="panel-head"><div><h2>Nights</h2><span>Full = rooms booked plus rooms held for groups. Tick the prices to change.</span></div>
          {editable && <span className="action-row">
            <button className="btn sm" disabled={!shown.length} onClick={() => setPicked(picked.size === shown.length ? new Set() : new Set(shown.map((t: any) => k(t.date, t.roomTypeId))))}>{picked.size === shown.length && shown.length ? "Clear" : "Select all"}</button>
            <button className="btn sm primary" disabled={!picked.size || busy} onClick={accept}><Check size={14} /> Accept {picked.size || ""}</button>
          </span>}
        </div>
        <SmartTable id="revenue-1"><table className="data-table compact rev-table">
          <thead><tr><th>Night</th><th>Full</th><th className="num">New (7d)</th>{data.rules.market?.enabled && <th className="num">Nearby</th>}{data.types.map((t: any) => <th key={t.id}>{t.code}</th>)}</tr></thead>
          <tbody>{data.days.map((d: any) => (
            <tr key={d.date}>
              <td><b>{day(d.date)}</b></td>
              <td><div className="pickup-bar" title={`${d.sold} of ${d.capacity}`}><span style={{ width: `${d.occupancy}%` }} /></div><small className="muted">{d.occupancy}%</small></td>
              <td className="num">{d.pickup}</td>
              {data.rules.market?.enabled && <td className="num" title={d.marketSearched ? `${d.marketCount} nearby hotels` : "Not searched yet: press Refresh under Nearby hotels"}>{d.marketMedianCents != null ? dollars(d.marketMedianCents) : <span className="muted">—</span>}</td>}
              {d.types.map((t: any) => (
                <td key={t.roomTypeId} title={t.reasons.join(" · ")}>
                  {t.currentCents == null ? <span className="muted">—</span> : !t.show ? <span className="muted">{dollars(t.currentCents)}</span> : (
                    <label className="rev-cell">
                      {editable && <input type="checkbox" checked={picked.has(k(d.date, t.roomTypeId))} onChange={() => setPicked((p) => { const n = new Set(p); const key = k(d.date, t.roomTypeId); if (n.has(key)) n.delete(key); else n.add(key); return n; })} />}
                      <span className="muted strike">{dollars(t.currentCents)}</span>
                      <b className={t.changePercent > 0 ? "rev-up" : "rev-down"}>{dollars(t.suggestedCents)}</b>
                      <small className={t.changePercent > 0 ? "rev-up" : "rev-down"}>{t.changePercent > 0 ? "+" : ""}{t.changePercent}%</small>
                    </label>
                  )}
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table></SmartTable>
        <p className="hint" style={{ padding: "0 20px 16px" }}>Point at a price to see why. Accepted prices become that night's {data.rateCode} price (like the rates calendar) and go to SHR; OTA rates that follow {data.rateCode} move with it.</p>
      </div>
      <MarketPanel onChanged={reload} />
      <Sheet open={settings} wide onClose={() => setSettings(false)}>{settings && <RulesForm rules={data.rules} types={data.types} onDone={() => { setSettings(false); reload(); }} />}</Sheet>
    </>
  );
}

function RulesForm({ rules, types, onDone }: { rules: any; types: any[]; onDone: () => void }) {
  const toast = useToast();
  const plans = useLoad<any[]>("/rate-plans");
  const [f, setF] = useState<any>(() => ({ ...rules, bands: rules.bands.map((b: any) => ({ ...b })), floors: { ...rules.floors }, ceilings: { ...rules.ceilings } }));
  const [busy, setBusy] = useState(false);
  const num = (v: string) => (v === "" ? 0 : Number(v));
  const money = (c: number | undefined) => (c != null ? (c / 100).toFixed(2) : "");
  const cents = (v: string) => (v.trim() === "" ? undefined : Math.round(Number(v) * 100));
  const save = async () => {
    setBusy(true);
    try {
      const clean = (m: Record<string, number | undefined>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v != null && !Number.isNaN(v))) as Record<string, number>;
      await api("PUT", "/admin-settings/revenue", { ...f, bands: [...f.bands].sort((a: any, b: any) => a.minOccupancy - b.minOccupancy), floors: clean(f.floors), ceilings: clean(f.ceilings) });
      toast("Revenue rules saved"); onDone();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="sheet-form">
      <h2>Revenue rules</h2>
      <p className="muted">Suggestions start from the rate code's standard price for each room type.</p>
      <div className="form-grid">
        <Field label="Rate code"><select value={f.rateCode} onChange={(e) => setF({ ...f, rateCode: e.target.value })}>{(plans.data ?? []).filter((p) => p.isActive && !p.parentRatePlanId).map((p) => <option key={p.id} value={p.code}>{p.code} · {p.name}</option>)}</select></Field>
        <Field label="Rounding"><select value={f.rounding} onChange={(e) => setF({ ...f, rounding: e.target.value })}><option value="whole">Whole dollars ($129)</option><option value="99">.99 ($128.99)</option><option value="none">Exact</option></select></Field>
        <Field label="Show changes of at least (%)"><input type="number" min={0} max={50} value={f.minChangePercent} onChange={(e) => setF({ ...f, minChangePercent: num(e.target.value) })} /></Field>
      </div>
      <h3>How full → price change</h3>
      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>When the hotel is at least (% full)</th><th>Change price by (%)</th><th /></tr></thead>
        <tbody>{f.bands.map((b: any, i: number) => (
          <tr key={i}>
            <td><input className="cell-input" type="number" min={0} max={100} value={b.minOccupancy} onChange={(e) => { const bands = [...f.bands]; bands[i] = { ...b, minOccupancy: num(e.target.value) }; setF({ ...f, bands }); }} /></td>
            <td><input className="cell-input" type="number" min={-50} max={200} value={b.adjustPercent} onChange={(e) => { const bands = [...f.bands]; bands[i] = { ...b, adjustPercent: num(e.target.value) }; setF({ ...f, bands }); }} /></td>
            <td className="num">{f.bands.length > 1 && <button className="btn sm" onClick={() => setF({ ...f, bands: f.bands.filter((_: any, j: number) => j !== i) })}>Remove</button>}</td>
          </tr>
        ))}</tbody>
      </table></div>
      {f.bands.length < 12 && <button className="btn sm" style={{ marginTop: 8 }} onClick={() => setF({ ...f, bands: [...f.bands, { minOccupancy: 100, adjustPercent: 0 }] })}>Add a step</button>}
      <h3>Booking pace & last minute</h3>
      <div className="form-grid">
        <Field label="New bookings in 7 days (at least)"><input type="number" min={1} max={100} value={f.paceBookings} onChange={(e) => setF({ ...f, paceBookings: num(e.target.value) })} /></Field>
        <Field label="…then raise by (%)"><input type="number" min={0} max={100} value={f.pacePercent} onChange={(e) => setF({ ...f, pacePercent: num(e.target.value) })} /></Field>
        <Field label="Last minute = within (days)"><input type="number" min={0} max={30} value={f.lastMinuteDays} onChange={(e) => setF({ ...f, lastMinuteDays: num(e.target.value) })} /></Field>
        <Field label="…and under (% full)"><input type="number" min={0} max={100} value={f.lastMinuteBelowOccupancy} onChange={(e) => setF({ ...f, lastMinuteBelowOccupancy: num(e.target.value) })} /></Field>
        <Field label="…then lower by (%)"><input type="number" min={0} max={50} value={f.lastMinutePercent} onChange={(e) => setF({ ...f, lastMinutePercent: num(e.target.value) })} /></Field>
      </div>
      <h3>Lowest and highest price</h3>
      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>Room type</th><th>Never below ($)</th><th>Never above ($)</th></tr></thead>
        <tbody>{types.map((t) => (
          <tr key={t.id}><td><b>{t.code}</b> <small className="muted">{t.name}</small></td>
            <td><input className="cell-input" inputMode="decimal" defaultValue={money(f.floors[t.id])} onChange={(e) => setF({ ...f, floors: { ...f.floors, [t.id]: cents(e.target.value) } })} placeholder="No limit" /></td>
            <td><input className="cell-input" inputMode="decimal" defaultValue={money(f.ceilings[t.id])} onChange={(e) => setF({ ...f, ceilings: { ...f.ceilings, [t.id]: cents(e.target.value) } })} placeholder="No limit" /></td></tr>
        ))}</tbody>
      </table></div>
      <div className="action-row" style={{ marginTop: 14 }}>
        <button className="btn primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save rules"}</button>
        <button className="btn" onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}
