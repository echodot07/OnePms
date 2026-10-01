import { useState } from "react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, useDialog, useLoad, useToast } from "../ui";
import { SmartTable } from "../smartTable";

/** #/import → list + upload · #/import/<id> → match columns, check, import */
export function Import({ sub }: { sub: string | undefined }) {
  return sub ? <ImportBatch key={sub} id={sub} /> : <ImportHome />;
}

function ImportHome() {
  const toast = useToast();
  const list = useLoad<any[]>("/imports");
  const [entity, setEntity] = useState<"guests" | "reservations">("reservations");
  const [busy, setBusy] = useState(false);

  const upload = async (file: File) => {
    if (file.size > 20 * 1024 * 1024) return toast("That file is over 20 MB. Split it into smaller exports.", "error");
    if (/\.(xlsx?|xlsm|pdf)$/i.test(file.name)) return toast("That's an Excel or PDF file. In your previous PMS choose CSV when you export (or open it in Excel → Save As → CSV) and upload that.", "error");
    setBusy(true);
    try {
      const content = await file.text();
      const r = await api<{ id: string }>("POST", "/imports", { entity, fileName: file.name, content });
      window.location.hash = `#/import/${r.id}`;
    } catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };

  return (
    <>
      <PageHead eyebrow="Management" title="Import from your previous PMS" sub="Upload a CSV export, match its columns, check it, then import. The original file is kept unchanged." />
      <div className="info-box" style={{ marginBottom: 16 }}>
        <b>How to export from your previous PMS:</b> run its guest list, in-house or reservation list report (arrivals + in-house, from today on), choose <b>CSV</b>, and save it. Common report layouts are recognized: the column titles are read from the report.
        Only <b>upcoming</b> and <b>in-house</b> reservations are imported; past stays stay in your previous PMS. In-house guests bring their current balance as an opening balance.
        <br /><b>Keep your previous PMS running</b> until you have compared both systems.
      </div>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><h2>New import</h2></div>
        <div className="form-section"><div className="form-grid cols-4">
          <Field label="What's in the file"><select value={entity} onChange={(e) => setEntity(e.target.value as any)}><option value="reservations">Reservations</option><option value="guests">Guest profiles</option></select></Field>
          <Field label="CSV file" wide><input type="file" accept=".csv,text/csv" disabled={busy} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} /></Field>
        </div>{busy && <p className="muted">Reading file…</p>}</div>
      </div>
      <div className="panel">
        <div className="panel-head"><h2>Earlier imports</h2></div>
        {!list.data ? <Loading error={list.error} /> : !list.data.length ? <div className="empty-note">No imports yet.</div> : (
          <SmartTable id="import-1"><table className="data-table compact">
            <thead><tr><th>File</th><th>Type</th><th>Rows</th><th>Status</th><th>Imported</th><th>When</th></tr></thead>
            <tbody>{list.data.map((b) => (
              <tr key={b.id} className="clickable" onClick={() => { window.location.hash = `#/import/${b.id}`; }}>
                <td><b>{b.fileName}</b></td><td>{b.entity}</td><td>{b.rowCount}</td>
                <td><span className={`pill ${b.status === "imported" ? "green" : b.status === "validated" ? "orange" : ""}`}>{b.status}</span></td>
                <td>{b.importedTotals ? `${b.importedTotals.imported} ok · ${b.importedTotals.failed} failed` : "—"}</td>
                <td><small className="muted">{new Date(b.createdAt).toLocaleString()} · {b.by}</small></td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </div>
    </>
  );
}

function ImportBatch({ id }: { id: string }) {
  const toast = useToast();
  const dialog = useDialog();
  const [show, setShow] = useState<string>("");
  const { data, error, reload } = useLoad<any>(`/imports/${id}${show ? `?status=${show}` : ""}`);
  const [mapping, setMapping] = useState<Record<string, string> | null>(null);
  const [dateOrder, setDateOrder] = useState<string | null>(null);
  const [fixCase, setFixCase] = useState<boolean | null>(null);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>(null);
  if (!data) return <Loading error={error} />;
  const b = data.batch;
  const m = mapping ?? (b.mapping as Record<string, string>);
  const headers = b.headers as string[];
  const c = data.counts as Record<string, number>;
  const done = b.status === "imported";
  const order = dateOrder ?? b.options?.dateOrder ?? "MDY";
  const fix = fixCase ?? b.options?.fixNameCase ?? true;
  const codes = (data.codes ?? []) as { field: string; label: string; column: string; choices: { code: string; name: string }[]; values: { raw: string; count: number; choice: string }[] }[];
  const warnings = (b.sourceTotals?.warnings ?? []) as string[];
  const matched = new Set(Object.values(m));
  const shown = headers.filter((h) => matched.has(h)).slice(0, 10);

  const check = async () => {
    setBusy(true);
    try {
      const valueMap = Object.fromEntries(codes.map((t) => [t.field, Object.fromEntries(t.values.map((v) => [v.raw, values[t.field]?.[v.raw] ?? v.choice]))]));
      const r = await api<any>("POST", `/imports/${id}/check`, { mapping: m, dateOrder: order, fixNameCase: fix, valueMap });
      setResult(r); setMapping(null); setValues({}); toast("Checked. Review the results below."); reload();
    }
    catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const commit = async () => {
    if (!(await dialog.confirm({ title: `Import ${c.mapped ?? 0} rows now?`, message: "They're added to OnePMS. The original file is kept unchanged.", ok: "Import" }))) return;
    setBusy(true);
    try { const r = await api<any>("POST", `/imports/${id}/commit`, {}); setResult(r); toast(`Imported ${r.imported} · ${r.failed} failed`); reload(); }
    catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHead eyebrow={`Import · ${b.entity}`} title={b.fileName} sub={`${b.rowCount} rows · uploaded ${new Date(b.createdAt).toLocaleString()} · file fingerprint ${b.fileSha256.slice(0, 12)}…`}
        actions={<a className="btn" href="#/import">← All imports</a>} />

      <div className="kpis">
        {["mapped", "skipped", "error", "imported", "staged"].filter((k) => c[k]).map((k) => (
          <div key={k} className="kpi clickable" onClick={() => setShow(show === k ? "" : k)}>
            <div className="label">{{ mapped: "Ready to import", skipped: "Skipped", error: "Problems", imported: "Imported", staged: "Not checked" }[k]}</div>
            <div className="value">{c[k]}</div>
          </div>
        ))}
        {b.sourceTotals?.balanceCentsToImport != null && <div className="kpi"><div className="label">Balances to bring over</div><div className="value">{dollars(b.sourceTotals.balanceCentsToImport)}</div></div>}
      </div>

      {result?.imported != null && (
        <div className={`info-box ${result.balanceCents !== result.expectedBalanceCents ? "warn-box" : ""}`} style={{ marginBottom: 16 }}>
          ✅ Imported <b>{result.imported}</b>, failed <b>{result.failed}</b>. Balances brought over: <b>{dollars(result.balanceCents)}</b> of {dollars(result.expectedBalanceCents)} expected.
          {result.balanceCents !== result.expectedBalanceCents && " ⚠️ They don't match — check the failed rows."}
        </div>
      )}

      {!done && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head"><div><h2>1. Match the columns</h2><span>Left: OnePMS. Right: the column in your file.</span></div>
            <div className="action-row">
              <label className="check" style={{ margin: 0 }} title="Only all-capitals or all-lowercase words are changed"><input type="checkbox" checked={fix} onChange={(e) => setFixCase(e.target.checked)} /> Fix name capitals (JOHN smith → John Smith)</label>
              <select className="select-sm" value={order} onChange={(e) => setDateOrder(e.target.value)} title="How dates are written in the file">
                <option value="MDY">Dates like 9/25/2026</option><option value="DMY">Dates like 25/9/2026</option><option value="YMD">Dates like 2026-09-25</option>
              </select>
              <button className="btn primary" disabled={busy} onClick={check}>2. Check rows</button>
            </div>
          </div>
          <div className="form-section"><div className="form-grid cols-4">
            {data.fields.map((f: any) => (
              <Field key={f.key} label={`${f.label}${f.required ? " *" : ""}`}>
                <select value={m[f.key] ?? ""} onChange={(e) => setMapping({ ...m, [f.key]: e.target.value })} className={f.required && !m[f.key] ? "need" : ""}>
                  <option value="">— not in file —</option>
                  {headers.map((h) => <option key={h} value={h}>{h}</option>)}
                </select>
              </Field>
            ))}
          </div></div>
        </div>
      )}

      {!done && codes.length > 0 && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head"><div><h2>Match codes</h2><span>Each code found in the file, and what it becomes in OnePMS. Run Check again after changing.</span></div></div>
          <div className="form-section"><div className="form-grid cols-4">
            {codes.flatMap((t) => t.values.map((v) => (
              <Field key={`${t.field}:${v.raw}`} label={`${t.label}: ${v.raw} (${v.count})`}>
                <select value={values[t.field]?.[v.raw] ?? v.choice} onChange={(e) => setValues({ ...values, [t.field]: { ...values[t.field], [v.raw]: e.target.value } })}>
                  <option value="">{t.field === "rateCode" ? "Pick by length of stay" : "— no match (kept as a comment) —"}</option>
                  {t.choices.map((o) => <option key={o.code} value={o.code}>{o.code} · {o.name}</option>)}
                </select>
              </Field>
            )))}
          </div></div>
        </div>
      )}

      {!done && warnings.length > 0 && (
        <div className="info-box warn-box" style={{ marginBottom: 16 }}>{warnings.map((w) => <div key={w}>⚠️ {w}</div>)}</div>
      )}

      {!done && b.status === "validated" && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head">
            <div><h2>3. Import</h2><span>{c.mapped ?? 0} rows are ready. Rows with problems are left out; fix them in your previous PMS and upload again.</span></div>
            <button className="btn primary" disabled={busy || !c.mapped} onClick={commit}>{busy ? "Importing…" : `Import ${c.mapped ?? 0} rows`}</button>
          </div>
        </div>
      )}

      <div className="panel">
        <div className="panel-head"><h2>{show ? `Rows: ${show}` : "First rows"}</h2>{show && <button className="btn sm" onClick={() => setShow("")}>Show all</button>}</div>
        <SmartTable id="import-2"><table className="data-table compact">
          <thead><tr><th>Row</th><th>Status</th><th>Problem / note</th>{shown.map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{data.rows.map((r: any) => (
            <tr key={r.id} className={r.status === "error" ? "row-warn" : r.status === "skipped" ? "row-muted" : ""}>
              <td>{r.rowNumber}</td>
              <td><span className={`pill ${r.status === "imported" || r.status === "mapped" ? "green" : r.status === "error" ? "red" : ""}`}>{r.status}</span></td>
              <td className="cell-details">{(r.errors ?? []).join("; ")}{r.targetId && <a href={`#/${b.entity === "guests" ? "guests" : "reservations"}/${r.targetId}`}> open →</a>}</td>
              {shown.map((h) => <td key={h}>{r.raw[h]}</td>)}
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </div>
    </>
  );
}
