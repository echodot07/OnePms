/**
 * Super Admin → Website: messages sent from the public website (Contact us
 * and Privacy request forms), and the business details the website shows
 * (company name, address, emails, price wording, refund window, policy date,
 * status notice).
 */
import { useEffect, useState } from "react";
import { Check, Mail, Save } from "lucide-react";
import { api } from "../api";
import { Field, Loading, Sheet, useDialog, useLoad, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const TOPIC: Record<string, string> = {
  sales: "Sales / demo", support: "Help with OnePMS", billing: "Billing", legal: "Legal / copyright", other: "Other",
  access: "See my data", export: "Download my data", correct: "Correct my data", delete: "Delete my data", opt_out: "Stop marketing email",
};
const STATUS: Record<string, [string, string]> = { open: ["New", "orange"], in_progress: ["In progress", "blue"], done: ["Done", "green"], rejected: ["Closed (no action)", ""] };
const when = (d: string) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const day = (d: string) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const ref = (id: string) => `R-${id.slice(0, 8).toUpperCase()}`;

type Req = {
  id: string; kind: "contact" | "privacy"; topic: string; name: string; email: string; phone: string | null; hotelName: string | null;
  message: string; status: string; adminNote: string | null; dueAt: string | null; handledAt: string | null; createdAt: string;
};

export function WebsiteAdmin({ onChanged }: { onChanged: () => void }) {
  const [view, setView] = useState<"messages" | "details">("messages");
  return (
    <>
      <div className="seg" style={{ marginBottom: 16 }}>
        <button className={view === "messages" ? "active" : ""} onClick={() => setView("messages")}>Messages</button>
        <button className={view === "details" ? "active" : ""} onClick={() => setView("details")}>Business details</button>
      </div>
      {view === "messages" ? <Messages onChanged={onChanged} /> : <Details />}
    </>
  );
}

function Messages({ onChanged }: { onChanged: () => void }) {
  const [filter, setFilter] = useState<"open" | "all" | "contact" | "privacy">("open");
  const [openId, setOpenId] = useState<string | null>(null);
  const { data, error, reload } = useLoad<{ open: number; rows: Req[] }>("/platform/requests");
  const toast = useToast();
  const dialog = useDialog();
  const rows = (data?.rows ?? []).filter((r) => filter === "all" ? true : filter === "open" ? r.status === "open" || r.status === "in_progress" : r.kind === filter);
  const current = data?.rows.find((r) => r.id === openId) ?? null;
  const update = async (r: Req, status: string, adminNote = r.adminNote, msg = "Saved") => {
    try { await api("PATCH", `/platform/requests/${r.id}`, { status, adminNote }); toast(msg); reload(); onChanged(); } catch (e: any) { toast(e.message, "error"); }
  };
  const note = async (r: Req) => {
    const t = await dialog.ask({ title: "Your note", message: "Only you see this (for example what you did or when you replied).", input: { multiline: true, required: false }, ok: "Save note" });
    if (t !== null) update(r, r.status === "open" ? "in_progress" : r.status, t || null, "Note saved");
  };
  const overdue = (r: Req) => !!r.dueAt && (r.status === "open" || r.status === "in_progress") && new Date(r.dueAt) < new Date();
  return (
    <div className="panel">
      <div className="panel-head">
        <div><h2>Website messages</h2><span>{data ? `${data.open} waiting` : "…"} · from Contact us and Privacy request. You also get each one by email.</span></div>
        <div className="seg">{([["open", "Waiting"], ["contact", "Contact"], ["privacy", "Privacy"], ["all", "All"]] as const).map(([k, l]) => <button key={k} className={filter === k ? "active" : ""} onClick={() => setFilter(k)}>{l}</button>)}</div>
      </div>
      {!data ? <Loading error={error} /> : !rows.length ? <div className="empty-note">No messages here.</div> : (
        <SmartTable id="platform-website" placeholder="Search name, email, message">
          <table className="data-table compact">
            <thead><tr><th>Sent</th><th>From</th><th>Type</th><th>Message</th><th>Status</th><th data-nosort /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td data-sort={r.createdAt}>{when(r.createdAt)}<small className="muted" style={{ display: "block" }}>{ref(r.id)}</small></td>
                <td><b>{r.name}</b><a style={{ display: "block" }} href={`mailto:${r.email}?subject=${encodeURIComponent(`Re: your message to OnePMS (${ref(r.id)})`)}`}>{r.email}</a>
                  {r.phone && <small className="muted" style={{ display: "block" }}>{r.phone}</small>}{r.hotelName && <small className="muted" style={{ display: "block" }}>{r.hotelName}</small>}</td>
                <td>{r.kind === "privacy" ? <span className="pill purple">Privacy</span> : <span className="pill">Contact</span>}<small style={{ display: "block" }}>{TOPIC[r.topic] ?? r.topic}</small>
                  {r.dueAt && r.status !== "done" && r.status !== "rejected" && <small className={overdue(r) ? "amt-due" : "muted"} style={{ display: "block" }}>Answer by {day(r.dueAt)}</small>}</td>
                <td className="cell-wrap" style={{ maxWidth: 420 }}>
                  <button type="button" className="msg-preview" onClick={() => setOpenId(r.id)} title="Open the full message">{r.message.length > 180 ? `${r.message.slice(0, 180)}…` : r.message}</button>
                  {r.adminNote && <small className="muted" style={{ display: "block", marginTop: 4 }}>Your note: {r.adminNote}</small>}</td>
                <td><span className={`pill ${STATUS[r.status]?.[1] ?? ""}`}>{STATUS[r.status]?.[0] ?? r.status}</span></td>
                <td className="num"><span className="row-actions">
                  <button className="btn sm primary" onClick={() => setOpenId(r.id)}>Open</button>
                  {r.status !== "done" ? <button className="btn sm" onClick={() => update(r, "done", r.adminNote, "Marked done")}><Check size={14} /> Done</button>
                    : <button className="btn sm" onClick={() => update(r, "open", r.adminNote, "Reopened")}>Reopen</button>}
                  <button className="btn sm" onClick={() => note(r)}>Note</button>
                </span></td>
              </tr>
            ))}</tbody>
          </table>
        </SmartTable>
      )}
      <Sheet open={!!current} onClose={() => setOpenId(null)} wide>
        {current && <div style={{ padding: 4 }}>
          <h2 style={{ marginTop: 0 }}>{current.kind === "privacy" ? "Privacy request" : "Website message"} · {ref(current.id)}</h2>
          <p className="muted">{when(current.createdAt)} · {TOPIC[current.topic] ?? current.topic} · <span className={`pill ${STATUS[current.status]?.[1] ?? ""}`}>{STATUS[current.status]?.[0]}</span></p>
          <div className="info-box" style={{ marginBottom: 12 }}>
            <b>{current.name}</b> · <a href={`mailto:${current.email}`}>{current.email}</a>{current.phone && <> · {current.phone}</>}{current.hotelName && <> · {current.hotelName}</>}
          </div>
          <div className="panel" style={{ padding: 16, whiteSpace: "pre-wrap", marginBottom: 12 }}>{current.message}</div>
          {current.kind === "privacy" && <div className="info-box" style={{ marginBottom: 12 }}>Check it's really them before sharing or deleting anything: reply from the email address on their account. {current.dueAt && <>Answer by <b>{day(current.dueAt)}</b>.</>}</div>}
          {current.adminNote && <p className="muted">Your note: {current.adminNote}</p>}
          <div className="action-row">
            <a className="btn primary" href={`mailto:${current.email}?subject=${encodeURIComponent(`Re: your message to OnePMS (${ref(current.id)})`)}`}><Mail size={14} /> Reply by email</a>
            {current.status === "open" && <button className="btn" onClick={() => update(current, "in_progress", current.adminNote, "Marked in progress")}>In progress</button>}
            {current.status !== "done" && <button className="btn" onClick={() => update(current, "done", current.adminNote, "Marked done")}><Check size={14} /> Done</button>}
            {current.status !== "rejected" && current.status !== "done" && <button className="btn" onClick={() => update(current, "rejected", current.adminNote, "Closed")}>Close, no action</button>}
            <button className="btn" onClick={() => note(current)}>Note</button>
          </div>
        </div>}
      </Sheet>
    </div>
  );
}

type Site = {
  brandName: string; legalName: string; address: string; contactEmail: string; privacyEmail: string; phone: string; governingState: string;
  pricingHeadline: string; pricingDetail: string; refundFirstDays: number; policyDate: string; statusNote: string;
};

function Details() {
  const { data, error, reload } = useLoad<Site>("/platform/site");
  const [f, setF] = useState<Site | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => { if (data) setF(data); }, [data]);
  if (!f) return <Loading error={error} />;
  const set = (k: keyof Site) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: k === "refundFirstDays" ? Number(e.target.value || 0) : e.target.value });
  const save = async () => {
    setBusy(true);
    try { await api("PUT", "/platform/site", f); toast("Website details saved"); reload(); } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Business details on the website</h2><span>Shown in the footer, Contact page and policies. Empty fields are simply left out.</span></div>
        <button className="btn primary" disabled={busy} onClick={save}><Save size={14} /> {busy ? "Saving…" : "Save"}</button></div>
      <div className="form-section"><div className="form-grid cols-2">
        <Field label="Brand name"><input value={f.brandName} onChange={set("brandName")} /></Field>
        <Field label="Registered business name" hint="e.g. OnePMS LLC. Used in the copyright line and policies."><input value={f.legalName} onChange={set("legalName")} /></Field>
        <Field label="Business address"><input value={f.address} onChange={set("address")} /></Field>
        <Field label="Phone"><input value={f.phone} onChange={set("phone")} /></Field>
        <Field label="Contact email"><input type="email" value={f.contactEmail} onChange={set("contactEmail")} /></Field>
        <Field label="Privacy email" hint="For privacy questions. Empty = contact email."><input type="email" value={f.privacyEmail} onChange={set("privacyEmail")} /></Field>
        <Field label="Governing law (US state)" hint="e.g. Missouri. Used in the Terms of service."><input value={f.governingState} onChange={set("governingState")} /></Field>
        <Field label="Policies effective date"><input type="date" value={f.policyDate} onChange={set("policyDate")} /></Field>
      </div></div>
      <div className="form-section"><div className="form-grid cols-2">
        <Field label="Pricing headline"><input value={f.pricingHeadline} onChange={set("pricingHeadline")} /></Field>
        <Field label="Full refund window for new hotels (days)" hint="0 = no change-of-mind refunds. Billing mistakes are always refunded."><input type="number" min={0} max={90} value={f.refundFirstDays} onChange={set("refundFirstDays")} /></Field>
        <Field label="Pricing details"><textarea rows={3} value={f.pricingDetail} onChange={set("pricingDetail")} /></Field>
        <Field label="Status notice" hint="Shown as a banner on the website, e.g. planned maintenance. Empty = none."><textarea rows={3} value={f.statusNote} onChange={set("statusNote")} /></Field>
      </div></div>
    </div>
  );
}

/** Super Admin → Errors: server errors recorded by OnePMS's built-in monitoring. */
export function ErrorsAdmin({ onChanged }: { onChanged: () => void }) {
  const { data, error, reload } = useLoad<{ open: number; rows: any[] }>("/platform/errors");
  const [openId, setOpenId] = useState<string | null>(null);
  const toast = useToast();
  const fixed = async (id: string) => {
    try { await api("POST", `/platform/errors/${id}/fixed`, {}); toast("Marked fixed. If it happens again it comes back here."); reload(); onChanged(); } catch (e: any) { toast(e.message, "error"); }
  };
  const cur = data?.rows.find((r) => r.id === openId);
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Server errors</h2><span>{data ? `${data.open} not fixed` : "…"} · OnePMS records unexpected errors here and emails you (at most once an hour per error). No hotel or guest data is kept.</span></div>
        <button className="btn sm" onClick={reload}>Refresh</button></div>
      {!data ? <Loading error={error} /> : !data.rows.length ? <div className="empty-note">No errors recorded.</div> : (
        <SmartTable id="platform-errors" placeholder="Search message or place">
          <table className="data-table compact">
            <thead><tr><th>Last seen</th><th>Error</th><th>Where</th><th className="num">Times</th><th>Status</th><th data-nosort /></tr></thead>
            <tbody>{data.rows.map((r) => (
              <tr key={r.id}>
                <td data-sort={r.lastSeenAt}>{when(r.lastSeenAt)}<small className="muted" style={{ display: "block" }}>first {day(r.createdAt)}</small></td>
                <td className="cell-wrap" style={{ maxWidth: 420 }}><button type="button" className="msg-preview" onClick={() => setOpenId(r.id)}>{r.message}</button></td>
                <td><code>{r.method} {r.route}</code></td>
                <td className="num">{r.count}</td>
                <td>{r.resolvedAt ? <span className="pill green">Fixed</span> : <span className="pill red">Open</span>}</td>
                <td className="num"><span className="row-actions">
                  <button className="btn sm" onClick={() => setOpenId(r.id)}>Details</button>
                  {!r.resolvedAt && <button className="btn sm" onClick={() => fixed(r.id)}><Check size={14} /> Fixed</button>}
                </span></td>
              </tr>
            ))}</tbody>
          </table>
        </SmartTable>
      )}
      <Sheet open={!!cur} onClose={() => setOpenId(null)} wide>
        {cur && <div>
          <h2 style={{ marginTop: 0 }}>{cur.message}</h2>
          <p className="muted"><code>{cur.method} {cur.route}</code> · {cur.count} time{cur.count === 1 ? "" : "s"} · last {when(cur.lastSeenAt)}</p>
          {cur.stack && <pre className="code-block" style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{cur.stack}</pre>}
          {!cur.resolvedAt && <button className="btn primary" onClick={() => fixed(cur.id)}><Check size={14} /> Mark fixed</button>}
        </div>}
      </Sheet>
    </div>
  );
}
