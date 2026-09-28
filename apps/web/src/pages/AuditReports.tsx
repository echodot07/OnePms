/**
 * Night Audit Reports: the Jonas list on the left, the report on the right.
 * Every report has the same controls (date or date range), Print and CSV.
 */
import { useEffect, useState } from "react";
import { Download, FileDown, FileText, Printer } from "lucide-react";
import { Loading, useLoad, useMe } from "../ui";
import { SmartTable } from "../smartTable";

type Col = { key: string; label: string; type?: "text" | "money" | "int" | "pct" | "bool" };
type Section = { title?: string; note?: string; columns: Col[]; rows: Record<string, any>[]; totals?: Record<string, any>; empty?: string };
type Report = { id: string; title: string; subtitle: string; sections: Section[]; notes?: string[] };
type Def = { id: string; title: string; description: string; period: "date" | "range" | "now" };

const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const money = (c: number) => { const s = `$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; return c < 0 ? `(${s})` : s; };
function cell(v: any, type?: Col["type"]) {
  if (v == null || v === "") return "";
  if (type === "money") return money(Number(v));
  if (type === "int") return Number(v).toLocaleString("en-US");
  if (type === "pct") return typeof v === "number" ? v.toFixed(2) : v;
  if (type === "bool") return v ? "Yes" : "";
  return String(v);
}
const isRight = (t?: Col["type"]) => t === "money" || t === "int" || t === "pct";
/** Long free text wraps; everything else stays on one line. */
const WRAP = new Set(["reason", "details", "reference", "error", "original", "action", "next", "what", "type", "for"]);
/** On screen, these columns are hidden when nothing in them (Print and CSV keep every column). */
const HIDE_WHEN_EMPTY = new Set(["void", "adjust", "adjustments", "voids", "override", "comp", "exempt", "confidential", "auth", "reference", "ledger", "originalAmount", "lastAmount", "exemptId", "payBy"]);
const blank = (v: any) => v == null || v === "" || v === 0 || v === false;
const visible = (s: Section) => s.columns.filter((c) => !HIDE_WHEN_EMPTY.has(c.key) || s.rows.some((r) => !blank(r[c.key])) || (s.totals && !blank(s.totals[c.key])));
const load = (k: string, d: string) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const save = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

export function AuditReports() {
  const { me } = useMe();
  const { data: list, error } = useLoad<Def[]>("/reports/audit");
  const last = addDays(me.businessDate, -1);
  const [id, setId] = useState(load("auditReports.id", "daily-activity"));
  const [date, setDate] = useState(last);
  const [from, setFrom] = useState(last);
  const [to, setTo] = useState(last);
  const [days, setDays] = useState("7");
  const [limit, setLimit] = useState("500");
  const [source, setSource] = useState<"live" | "archive">("live");
  const archive = useLoad<{ businessDate: string; versions: { version: number; createdAt: string; by: string | null }[] }[]>(source === "archive" ? "/reports/audit-archive" : null);
  const [archDate, setArchDate] = useState<string | null>(null);
  const [archVersion, setArchVersion] = useState<number | null>(null);
  if (!list) return <Loading error={error} />;
  const def = list.find((d) => d.id === id) ?? list[0]!;
  const qs = new URLSearchParams(def.period === "date" ? { date } : def.period === "range" ? { from, to } : {});
  if (def.id === "credit-limit") qs.set("limit", limit);
  if (def.id === "deposits" || def.id === "expiring-rates") qs.set("days", days);
  const archDay = archive.data?.find((a) => a.businessDate === archDate) ?? archive.data?.[0];
  const url = source === "archive" && archDay
    ? `/reports/audit-archive/${archDay.businessDate}/${def.id}?${archVersion && archDay.versions.some((v) => v.version === archVersion) ? `version=${archVersion}` : ""}`
    : `/reports/audit/${def.id}?${qs.toString()}`;
  const pick = (x: string) => { setId(x); save("auditReports.id", x); };

  const print = () => {
    const f = document.createElement("iframe");
    f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
    f.src = `/api${url}&format=html`;
    f.onload = () => { f.contentWindow?.focus(); f.contentWindow?.print(); setTimeout(() => f.remove(), 60_000); };
    document.body.appendChild(f);
  };

  return (
    <div className="ar-layout">
      <nav className="panel ar-list" aria-label="Night audit reports">
        <div className="ar-list-head">Night Audit Reports</div>
        {list.map((d) => (
          <button key={d.id} className={`ar-item ${d.id === def.id ? "active" : ""}`} onClick={() => pick(d.id)} title={d.description}>
            <FileText size={15} /> {d.title}
          </button>
        ))}
      </nav>
      <div className="ar-main">
        <div className="filterbar">
          <div className="field ar-picker"><label>Report</label>
            <select value={def.id} onChange={(e) => pick(e.target.value)}>{list.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}</select>
          </div>
          <div className="field sm"><label>Show</label>
            <select value={source} onChange={(e) => setSource(e.target.value as "live" | "archive")}><option value="live">Live from the database</option><option value="archive">Archived at close day</option></select>
          </div>
          {source === "archive" && (!archive.data ? <span className="muted">Loading archive…</span> : !archive.data.length ? <span className="muted">Nothing archived yet. Reports are archived when a day is closed.</span> : <>
            <div className="field sm"><label>Closed date</label>
              <select value={archDay?.businessDate} onChange={(e) => { setArchDate(e.target.value); setArchVersion(null); }}>{archive.data.map((a) => <option key={a.businessDate}>{a.businessDate}</option>)}</select></div>
            {archDay && archDay.versions.length > 1 && <div className="field sm"><label>Version</label>
              <select value={archVersion ?? archDay.versions[0]!.version} onChange={(e) => setArchVersion(Number(e.target.value))}>{archDay.versions.map((v) => <option key={v.version} value={v.version}>v{v.version} · {new Date(v.createdAt).toLocaleString()}</option>)}</select></div>}
          </>)}
          {source === "live" && def.period === "date" && <div className="field sm"><label>Business date</label><input type="date" value={date} max={me.businessDate} onChange={(e) => e.target.value && setDate(e.target.value)} /></div>}
          {source === "live" && def.period === "range" && <>
            <div className="field sm"><label>From</label><input type="date" value={from} max={me.businessDate} onChange={(e) => e.target.value && setFrom(e.target.value)} /></div>
            <div className="field sm"><label>To</label><input type="date" value={to} max={me.businessDate} onChange={(e) => e.target.value && setTo(e.target.value)} /></div>
          </>}
          {(def.id === "deposits" || def.id === "expiring-rates") && <div className="field sm"><label>Look ahead (days)</label><input type="number" min={1} max={90} value={days} onChange={(e) => setDays(e.target.value)} /></div>}
          {def.id === "credit-limit" && <div className="field sm"><label>Credit limit ($)</label><input type="number" min={0} step={50} value={limit} onChange={(e) => setLimit(e.target.value)} /></div>}
          <div className="ar-actions">
            <button className="btn" onClick={print}><Printer size={16} /> Print / PDF</button>
            <a className="btn" href={`/api${url}&format=csv`} download><Download size={16} /> CSV</a>
            <a className="btn" href={`/api${url}&format=pdf`} download><FileDown size={16} /> PDF</a>
          </div>
        </div>
        <ReportView url={url} description={def.description} />
      </div>
    </div>
  );
}

function ReportView({ url, description }: { url: string; description: string }) {
  const { data: r, error } = useLoad<Report>(url);
  const [shown, setShown] = useState<Report | null>(null);
  useEffect(() => { if (r) setShown(r); }, [r]);
  if (!shown) return <Loading error={error} />;
  return (
    <div className={`panel ar-report ${r ? "" : "ar-loading"}`}>
      <div className="panel-head"><div><h2>{shown.title}</h2><span>{shown.subtitle} · {description}</span></div></div>
      {error && <div className="form-error" style={{ margin: 16 }}>{error}</div>}
      {(shown.notes ?? []).map((n) => <div key={n} className="info-box" style={{ margin: "16px 20px 0" }}>{n}</div>)}
      {shown.sections.map((sct, i) => (
        <div key={i} className="ar-section">
          {sct.title && <h3>{sct.title}</h3>}
          {sct.note && <p className="hint" style={{ margin: "0 20px 8px" }}>{sct.note}</p>}
          {!sct.rows.length ? <div className="ar-empty">{sct.empty ?? "Nothing to show."}</div> : (
            <SmartTable id="auditreports-1"><table className="data-table compact ar-table">
              <thead><tr>{visible(sct).map((c) => <th key={c.key} className={isRight(c.type) ? "r" : ""}>{c.label}</th>)}</tr></thead>
              <tbody>{sct.rows.map((row, j) => (
                <tr key={j}>{visible(sct).map((c) => <td key={c.key} className={`${isRight(c.type) ? "r" : ""}${c.type === "money" && Number(row[c.key]) < 0 ? " neg" : ""}${WRAP.has(c.key) && String(row[c.key] ?? "").length > 24 ? " wrap" : (c.key === "guest" || c.key === "by") && String(row[c.key] ?? "").length > 12 ? " wrap-s" : ""}`}>{cell(row[c.key], c.type)}</td>)}</tr>
              ))}</tbody>
              {sct.totals && <tfoot><tr>{visible(sct).map((c) => <td key={c.key} className={isRight(c.type) ? "r" : ""}>{cell(sct.totals![c.key], c.type)}</td>)}</tr></tfoot>}
            </table></SmartTable>
          )}
        </div>
      ))}
    </div>
  );
}
