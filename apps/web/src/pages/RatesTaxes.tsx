/**
 * Rates & Taxes tab (Jonas layout): an Auto-Fill row, then one line per
 * period of identical nights. Nights already charged are locked.
 */
import { useState } from "react";
import { BadgePercent, FileSpreadsheet } from "lucide-react";
import { api, dollars } from "../api";
import { Loading, useLoad, useMe, useToast } from "../ui";

const md = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "numeric" });
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);

export function RatesTaxes({ id, onChanged, onTaxExempt }: { id: string; onChanged: () => void; onTaxExempt: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const { data, error, reload } = useLoad<any>(`/reservations/${id}/rate-periods`);
  const [fill, setFill] = useState<{ start: string; end: string; plan: string; amount: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return <div className="panel res-panel"><Loading error={error} /></div>;

  const manager = can("rate.override");
  const editable = data.periods.filter((p: any) => !p.locked);
  const canEdit = can("reservation.modify") && (data.status === "confirmed" || data.status === "checked_in");
  const firstOpen = editable[0]?.startDate ?? data.businessDate;
  const lastNight = addDays(data.departureDate, -1);
  const f = fill ?? { start: firstOpen > data.arrivalDate ? firstOpen : data.arrivalDate, end: lastNight, plan: "", amount: "" };

  const change = async (body: object, msg: string) => {
    setBusy(true);
    try {
      const r = await api<any>("POST", `/reservations/${id}/rate-periods`, body);
      toast(`${msg} · ${r.changed} night${r.changed === 1 ? "" : "s"}${r.skipped ? ` (${r.skipped} already charged, not changed)` : ""}`);
      reload(); onChanged();
    } catch (e: any) { toast(e.message, "error"); reload(); } finally { setBusy(false); }
  };
  const autoFill = () => {
    if (!f.plan && !f.amount) return toast("Pick a rate code or type a rate amount", "error");
    change({ startDate: f.start, endDate: f.end, ...(f.plan ? { ratePlanId: f.plan } : {}), ...(f.amount ? { amountCents: Math.round(Number(f.amount) * 100) } : {}) }, "Rates filled");
  };
  const allOn = (k: "complimentary" | "confidential") => editable.length > 0 && editable.every((p: any) => p[k]);
  const setAll = (k: "complimentary" | "confidential", v: boolean) => editable.length && change({ startDate: editable[0].startDate, endDate: editable.at(-1).endDate, [k]: v }, v ? `Marked ${k}` : `${k} removed`);

  const exportCsv = () => {
    const rows = [["Start Date", "End Date", "Nights", "Rate Code", "Rate Amount", "Tax per night", "Complimentary", "Confidential", "Override", "Tax Exempt", "Room"],
      ...data.periods.map((p: any) => [p.startDate, p.endDate, p.nights, p.ratePlanCode, (p.amountCents / 100).toFixed(2), (p.taxCents / 100).toFixed(2), p.complimentary, p.confidential, p.override, p.exemptReason ?? "", p.room ?? ""])];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + rows.map((r) => r.map((v: unknown) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\r\n")], { type: "text/csv" }));
    a.download = `rates-${id.slice(0, 8)}.csv`; a.click(); URL.revokeObjectURL(a.href);
  };

  return (
    <div className="panel res-panel rt">
      {canEdit && (
        <div className="rt-fill">
          <label>Start Date<input type="date" value={f.start} min={data.arrivalDate} max={lastNight} onChange={(e) => setFill({ ...f, start: e.target.value })} /></label>
          <label>End Date<input type="date" value={f.end} min={f.start} max={lastNight} onChange={(e) => setFill({ ...f, end: e.target.value })} /></label>
          <label>Rate Code<select value={f.plan} onChange={(e) => setFill({ ...f, plan: e.target.value })}>
            <option value="">—</option>{data.plans.map((p: any) => <option key={p.id} value={p.id}>{p.code}</option>)}
          </select></label>
          <label>Rate Amount<input type="number" min="0" step="0.01" value={f.amount} disabled={!manager} placeholder={manager ? "" : "Manager only"} onChange={(e) => setFill({ ...f, amount: e.target.value })} /></label>
          <button className="btn rt-go" disabled={busy} onClick={autoFill}>Auto-Fill Rates</button>
        </div>
      )}
      <div className="rs-toolbar">
        <button className="btn sm" onClick={onTaxExempt}><BadgePercent size={16} /> Guest Tax Exemptions{data.taxExempt ? " (on)" : ""}</button>
        <button className="btn sm" onClick={exportCsv}><FileSpreadsheet size={16} /> Export to Excel</button>
        <span className="muted" style={{ marginLeft: "auto" }}>Room {dollars(data.totals.roomCents)} · Tax {dollars(data.totals.taxCents)} · <b>Total {dollars(data.totals.roomCents + data.totals.taxCents)}</b></span>
      </div>
      <div className="table-wrap"><table className="data-table compact rt-table">
        <thead><tr>
          <th>Start Date</th><th>End Date</th><th>Nights</th><th>Rate Code</th><th>Package Rate</th><th style={{ textAlign: "right" }}>Rate Amount</th><th style={{ textAlign: "right" }}>Tax / night</th>
          <th>Complimentary<br /><input type="checkbox" aria-label="All complimentary" checked={allOn("complimentary")} disabled={!canEdit || !manager || busy || !editable.length} onChange={(e) => setAll("complimentary", e.target.checked)} /></th>
          <th>Confidential<br /><input type="checkbox" aria-label="All confidential" checked={allOn("confidential")} disabled={!canEdit || busy || !editable.length} onChange={(e) => setAll("confidential", e.target.checked)} /></th>
          <th>Override</th><th>Tax Exempt</th><th>Room</th>
        </tr></thead>
        <tbody>{data.periods.map((p: any) => {
          const live = canEdit && !p.locked;
          const range = { startDate: p.startDate, endDate: p.endDate };
          return (
            <tr key={p.startDate} className={p.locked ? "row-muted" : ""} title={p.locked ? "Already charged to the folio" : ""}>
              <td>{md(p.startDate)}</td><td>{md(p.endDate)}</td><td>{p.nights}</td>
              <td>{live ? (
                <select className="rt-sel" value={p.ratePlanId ?? ""} disabled={busy} onChange={(e) => e.target.value && change({ ...range, ratePlanId: e.target.value }, "Rate code changed")}>
                  {!data.plans.some((x: any) => x.id === p.ratePlanId) && <option value={p.ratePlanId ?? ""}>{p.ratePlanCode}</option>}
                  {data.plans.map((x: any) => <option key={x.id} value={x.id}>{x.code}</option>)}
                </select>) : p.ratePlanCode}</td>
              <td><input type="checkbox" disabled checked={false} title="Packages aren't set up" /></td>
              <td style={{ textAlign: "right" }}>{live && manager && !p.complimentary ? (
                <input key={`${p.startDate}-${p.amountCents}`} className="rt-amt" type="number" min="0" step="0.01" defaultValue={(p.amountCents / 100).toFixed(2)} disabled={busy}
                  onBlur={(e) => { const c = Math.round(Number(e.target.value) * 100); if (c !== p.amountCents && e.target.value !== "") change({ ...range, amountCents: c }, "Rate changed"); }}
                  onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />) : dollars(p.amountCents)}</td>
              <td style={{ textAlign: "right" }}>{p.taxCents ? dollars(p.taxCents) : "—"}</td>
              <td><input type="checkbox" checked={p.complimentary} disabled={!live || !manager || busy} onChange={(e) => change({ ...range, complimentary: e.target.checked }, e.target.checked ? "Complimentary" : "Back to the rate code price")} /></td>
              <td><input type="checkbox" checked={p.confidential} disabled={!live || busy} onChange={(e) => change({ ...range, confidential: e.target.checked }, e.target.checked ? "Rate hidden on guest paperwork" : "Rate shown on guest paperwork")} /></td>
              <td><input type="checkbox" checked={p.override} disabled /></td>
              <td>{p.exemptReason === "manual" ? <span className="pill green">Yes</span> : p.exemptReason === "long_stay" ? <span className="pill green">Yes, night 31+</span> : ""}</td>
              <td>{p.room ?? "—"}</td>
            </tr>
          );
        })}</tbody>
      </table></div>
      {!manager && canEdit && <p className="hint" style={{ padding: "0 14px" }}>You can change the rate code and confidential. Typing a rate or making nights complimentary needs a manager.</p>}
    </div>
  );
}
