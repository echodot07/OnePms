/**
 * Administration → Documents: registration card, guest agreement, folio,
 * receipt and confirmation email templates, with preview, print, PDF,
 * version history and the hotel details (logo, phone, email, website).
 *
 * Saving makes a new version. Documents a guest already signed keep the
 * version they signed.
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Download, Plus, Printer, Trash2 } from "lucide-react";
import { api } from "../api";
import { Field, Loading, useDialog, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

type Block =
  | { type: "heading"; text: string } | { type: "text"; text: string } | { type: "fields"; title?: string; fields: string[] }
  | { type: "checkbox"; id: string; label: string; required: boolean } | { type: "signature"; label: string } | { type: "employee"; label: string }
  | { type: "charges"; taxesSeparate: boolean } | { type: "totals" } | { type: "payment" };
type Content = { title: string; subject?: string; showLogo: boolean; showHotelContact: boolean; footer: string; blocks: Block[] };

const BLOCK_LABEL: Record<Block["type"], string> = {
  heading: "Heading", text: "Paragraph", fields: "Fields", checkbox: "Acknowledgment checkbox", signature: "Guest signature", employee: "Employee",
  charges: "Folio charges", totals: "Folio totals", payment: "Payment details",
};
const NEW_BLOCK: Record<Block["type"], () => Block> = {
  heading: () => ({ type: "heading", text: "New section" }), text: () => ({ type: "text", text: "" }), fields: () => ({ type: "fields", fields: ["guest.name"] }),
  checkbox: () => ({ type: "checkbox", id: `rule_${Math.random().toString(36).slice(2, 7)}`, label: "", required: true }),
  signature: () => ({ type: "signature", label: "Guest signature" }), employee: () => ({ type: "employee", label: "Checked in by" }),
  charges: () => ({ type: "charges", taxesSeparate: true }), totals: () => ({ type: "totals" }), payment: () => ({ type: "payment" }),
};

export function Templates() {
  const { can } = useMe();
  const list = useLoad<any>("/document-templates");
  const [id, setId] = useState<string | null>(null);
  if (!list.data) return <Loading error={list.error} />;
  const { templates, kinds } = list.data;
  const current = id ?? templates[0]?.id ?? null;
  return (
    <>
      <Branding />
      <div className="roles-layout">
        <div className="panel">
          <div className="panel-head"><h2>Templates</h2></div>
          <div className="role-list">
            {Object.entries(kinds).map(([k, label]) => (
              <div key={k}>
                <div className="nav-group" style={{ padding: "8px 14px 2px" }}>{label as string}</div>
                {templates.filter((t: any) => t.kind === k).map((t: any) => (
                  <button key={t.id} className={t.id === current ? "active" : ""} onClick={() => setId(t.id)}>
                    {t.name}<small>v{t.currentVersion}{t.isActive ? "" : " · off"}</small>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
        {current && (can("document.templates") ? <Editor key={current} id={current} fields={list.data.fields} onSaved={list.reload} onCreated={(x) => { list.reload(); setId(x); }} />
          : <div className="panel"><div className="empty-note">You can print documents, but only managers with "Edit … templates" permission can change them.</div></div>)}
      </div>
    </>
  );
}

function Editor({ id, fields, onSaved, onCreated }: { id: string; fields: Record<string, { label: string }>; onSaved: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const dialog = useDialog();
  const t = useLoad<any>(`/document-templates/${id}`);
  const [c, setC] = useState<Content | null>(null);
  const [name, setName] = useState("");
  const [active, setActive] = useState(true);
  const [viewing, setViewing] = useState<number | null>(null);
  const [html, setHtml] = useState("");
  useEffect(() => { if (t.data) { setC(t.data.content); setName(t.data.name); setActive(t.data.isActive); setViewing(null); } }, [t.data]);

  // Live preview with sample data (debounced).
  const json = useMemo(() => JSON.stringify(c), [c]);
  useEffect(() => {
    if (!c) return;
    const h = setTimeout(async () => {
      try {
        const r = await fetch("/api/document-templates/preview", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: c }) });
        setHtml(r.ok ? await r.text() : `<p style="font:14px sans-serif;color:#b91c1c">${(await r.json().catch(() => ({}))).error ?? "Preview failed"}</p>`);
      } catch { /* offline */ }
    }, 350);
    return () => clearTimeout(h);
  }, [json]);

  if (!t.data || !c) return <Loading error={t.error} />;
  const dirty = JSON.stringify(c) !== JSON.stringify(t.data.content) || name !== t.data.name || active !== t.data.isActive;
  const setBlock = (i: number, b: Block) => setC({ ...c, blocks: c.blocks.map((x, j) => (j === i ? b : x)) });
  const move = (i: number, d: -1 | 1) => { const b = [...c.blocks]; const [x] = b.splice(i, 1); b.splice(i + d, 0, x!); setC({ ...c, blocks: b }); };

  const save = async () => {
    const note = await dialog.ask({ title: "Save as a new version?", message: `This becomes version ${t.data.versions[0].version + 1}. Documents already signed keep the version they were signed with.`, ok: "Save", input: { label: "What changed (optional)", required: false } });
    if (note === null) return;
    try { await api("PUT", `/document-templates/${id}`, { name, isActive: active, content: c, note: note || undefined }); toast("Template saved"); t.reload(); onSaved(); }
    catch (e: any) { toast(e.message, "error"); }
  };
  const viewVersion = async (v: number) => { setC(await api("GET", `/document-templates/${id}/versions/${v}`)); setViewing(v); };
  const restore = async (v: number) => {
    if (!(await dialog.confirm({ title: `Make version ${v} current again?`, message: "It's saved as a new version, so nothing in the history is lost.", ok: "Restore" }))) return;
    try { await api("POST", `/document-templates/${id}/restore/${v}`, {}); toast(`Version ${v} restored`); t.reload(); onSaved(); } catch (e: any) { toast(e.message, "error"); }
  };
  const copy = async () => {
    const n = await dialog.ask({ title: "Copy this template", message: "Use copies for a second agreement (e.g. monthly stays).", ok: "Create copy", input: { label: "Name", placeholder: `${name} (copy)` } });
    if (!n) return;
    try { const r = await api<any>("POST", "/document-templates", { kind: t.data.kind, name: n, content: c }); toast("Copy created"); onCreated(r.id); } catch (e: any) { toast(e.message, "error"); }
  };
  const pdf = async () => {
    const r = await fetch("/api/document-templates/preview", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: c, format: "pdf" }) });
    if (!r.ok) return toast("PDF failed", "error");
    const a = document.createElement("a"); a.href = URL.createObjectURL(await r.blob()); a.download = `${name}.pdf`; a.click();
  };
  const print = () => { const w = window.open("", "_blank"); if (w) { w.document.write(html.replace("</body>", "<script>print()</script></body>")); w.document.close(); } };
  const signable = t.data.kind === "registration_card" || t.data.kind === "guest_agreement";

  return (
    <div className="tpl-layout">
      <div className="panel">
        <div className="panel-head">
          <div><h2>{name}</h2><span>Version {viewing ?? t.data.currentVersion}{viewing ? " (viewing old version, not saved)" : ""}{t.data.lastSignedAt ? ` · last signed ${new Date(t.data.lastSignedAt).toLocaleDateString()}` : ""}</span></div>
          <div className="action-row">
            <button className="btn sm" onClick={copy}>Copy</button>
            <button className="btn primary" disabled={!dirty} onClick={save}>Save version</button>
          </div>
        </div>
        <div className="form-section">
          {signable && <div className="info-box">Have the hotel's attorney review this wording. Signed copies never change when you edit.</div>}
          <div className="form-grid">
            <Field label="Template name"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Title on the page"><input value={c.title} onChange={(e) => setC({ ...c, title: e.target.value })} /></Field>
            {t.data.kind === "confirmation_email" && <Field label="Email subject" wide><input value={c.subject ?? ""} onChange={(e) => setC({ ...c, subject: e.target.value })} /></Field>}
          </div>
          <div className="chk-row">
            <label className="check"><input type="checkbox" checked={c.showLogo} onChange={(e) => setC({ ...c, showLogo: e.target.checked })} /> Show logo</label>
            <label className="check"><input type="checkbox" checked={c.showHotelContact} onChange={(e) => setC({ ...c, showHotelContact: e.target.checked })} /> Show hotel address and contact</label>
            <label className="check"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> In use</label>
          </div>
        </div>
        <div className="blocks">
          {c.blocks.map((b, i) => (
            <div key={i} className="block">
              <div className="block-head">
                <b>{BLOCK_LABEL[b.type]}</b>
                <div className="action-row">
                  <button className="btn sm" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Up"><ArrowUp size={14} /></button>
                  <button className="btn sm" disabled={i === c.blocks.length - 1} onClick={() => move(i, 1)} aria-label="Down"><ArrowDown size={14} /></button>
                  <button className="btn sm" onClick={() => setC({ ...c, blocks: c.blocks.filter((_, j) => j !== i) })} aria-label="Remove"><Trash2 size={14} /></button>
                </div>
              </div>
              <BlockEditor b={b} fields={fields} onChange={(x) => setBlock(i, x)} />
            </div>
          ))}
          <div className="action-row" style={{ flexWrap: "wrap" }}>
            <select className="select-sm" value="" onChange={(e) => { const k = e.target.value as Block["type"]; if (k) setC({ ...c, blocks: [...c.blocks, NEW_BLOCK[k]()] }); }}>
              <option value="">+ Add a block…</option>
              {Object.entries(BLOCK_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
          <Field label="Footer"><textarea rows={2} value={c.footer} onChange={(e) => setC({ ...c, footer: e.target.value })} /></Field>
        </div>
        <div className="panel-head"><h2>Version history</h2></div>
        <SmartTable id="templates-1"><table className="data-table compact">
          <thead><tr><th>Version</th><th>Saved</th><th>By</th><th>Note</th><th></th></tr></thead>
          <tbody>{t.data.versions.map((v: any) => (
            <tr key={v.version}>
              <td>v{v.version}{v.version === t.data.currentVersion && <span className="pill green">Current</span>}</td>
              <td>{new Date(v.createdAt).toLocaleString()}</td><td>{v.by ?? "Setup"}</td><td>{v.note ?? ""}</td>
              <td className="action-row"><button className="btn sm" onClick={() => viewVersion(v.version)}>View</button>{v.version !== t.data.currentVersion && <button className="btn sm" onClick={() => restore(v.version)}>Restore</button>}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </div>
      <div className="panel tpl-preview">
        <div className="panel-head"><div><h2>Preview</h2><span>Sample guest and stay</span></div>
          <div className="action-row"><button className="btn sm" onClick={print}><Printer size={14} /> Print</button><button className="btn sm" onClick={pdf}><Download size={14} /> PDF</button></div></div>
        <iframe title="Preview" sandbox="allow-modals" srcDoc={html} className="doc-frame tall" />
      </div>
    </div>
  );
}

function BlockEditor({ b, fields, onChange }: { b: Block; fields: Record<string, { label: string }>; onChange: (b: Block) => void }) {
  const insert = (text: string, set: (v: string) => void) => (
    <select className="select-sm" value="" onChange={(e) => e.target.value && set(`${text}{{${e.target.value}}}`)} aria-label="Insert field">
      <option value="">Insert field…</option>{Object.entries(fields).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
    </select>
  );
  switch (b.type) {
    case "heading": return <input value={b.text} onChange={(e) => onChange({ ...b, text: e.target.value })} />;
    case "text": return <><textarea rows={3} value={b.text} onChange={(e) => onChange({ ...b, text: e.target.value })} />{insert(b.text, (text) => onChange({ ...b, text }))}</>;
    case "checkbox": return <>
      <textarea rows={2} value={b.label} placeholder="What the guest agrees to" onChange={(e) => onChange({ ...b, label: e.target.value })} />
      <label className="check"><input type="checkbox" checked={b.required} onChange={(e) => onChange({ ...b, required: e.target.checked })} /> Guest must tick this to sign</label>
    </>;
    case "signature": case "employee": return <input value={b.label} onChange={(e) => onChange({ ...b, label: e.target.value })} />;
    case "charges": return <label className="check"><input type="checkbox" checked={b.taxesSeparate} onChange={(e) => onChange({ ...b, taxesSeparate: e.target.checked })} /> Show taxes on their own lines</label>;
    case "fields": return <>
      <input placeholder="Section title (optional)" value={b.title ?? ""} onChange={(e) => onChange({ ...b, title: e.target.value || undefined } as Block)} />
      <div className="field-chips">
        {Object.entries(fields).map(([k, f]) => (
          <label key={k} className={`chip ${b.fields.includes(k) ? "active" : ""}`}>
            <input type="checkbox" hidden checked={b.fields.includes(k)} onChange={(e) => onChange({ ...b, fields: e.target.checked ? [...b.fields, k] : b.fields.filter((x) => x !== k) })} />{f.label}
          </label>
        ))}
      </div>
    </>;
    default: return <p className="hint">Filled in automatically.</p>;
  }
}

function Branding() {
  const { can } = useMe();
  const toast = useToast();
  const b = useLoad<any>("/property/branding");
  const [f, setF] = useState<any>(null);
  if (!b.data) return null;
  const v = f ?? { phone: b.data.phone ?? "", email: b.data.email ?? "", website: b.data.website ?? "", logoDataUrl: null };
  const logo = async (file: File | undefined) => {
    if (!file) return;
    if (!/^image\/(png|jpeg)$/.test(file.type)) return toast("Use a PNG or JPEG logo", "error");
    if (file.size > 280_000) return toast("Logo is too large (keep it under 280 KB)", "error");
    const r = new FileReader(); r.onload = () => setF({ ...v, logoDataUrl: r.result }); r.readAsDataURL(file);
  };
  const save = async () => { try { await api("PUT", "/property/branding", v); toast("Hotel details saved"); setF(null); b.reload(); } catch (e: any) { toast(e.message, "error"); } };
  return (
    <div className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-head"><div><h2>Hotel details on documents</h2><span>Name and address come from Hotel information.</span></div>{can("document.templates") && <button className="btn primary" disabled={!f} onClick={save}>Save</button>}</div>
      <fieldset disabled={!can("document.templates")} className="form-section" style={{ border: 0 }}>
        <div className="form-grid">
          <Field label="Phone"><input value={v.phone} onChange={(e) => setF({ ...v, phone: e.target.value })} /></Field>
          <Field label="Email"><input value={v.email} onChange={(e) => setF({ ...v, email: e.target.value })} /></Field>
          <Field label="Website"><input value={v.website} onChange={(e) => setF({ ...v, website: e.target.value })} /></Field>
          <Field label="Logo (PNG/JPEG)">
            <div className="rx-inline">{(v.logoDataUrl ?? b.data.logoDataUrl) && <img src={v.logoDataUrl ?? b.data.logoDataUrl} alt="Logo" style={{ maxHeight: 36 }} />}
              <input type="file" accept="image/png,image/jpeg" onChange={(e) => logo(e.target.files?.[0])} /></div>
          </Field>
        </div>
      </fieldset>
      {!f && <p className="hint" style={{ margin: "0 20px 14px" }}><Plus size={12} /> Changes show in every template preview after saving.</p>}
    </div>
  );
}
