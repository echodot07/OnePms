/**
 * OnePMS Super Admin console (the platform operator, not a hotel):
 * Hotels · Billing · Support · Website · Access codes · Activity.
 * - Billing: hotels pay by cash, Cash App, Venmo or Zelle; you confirm payments here and the paid-through date moves forward.
 * - Access codes are the only way a hotel can sign up; each is shown once.
 * - Revoking a used code suspends that hotel. Suspended hotels can't sign in.
 * - Password resets give a temporary password (shown once); the user must choose a new one.
 */
import { useState, type ReactNode } from "react";
import { Check, Copy, KeyRound, LogOut, Plus, RefreshCw, X } from "lucide-react";
import { api, dollars, type Me } from "../api";
import { Field, Loading, Sheet, useDialog, useLoad, useToast } from "../ui";
import { METHOD, PAY_STATUS } from "./Billing";
import { SmartTable } from "../smartTable";
import { SupportThread } from "./Support";
import { ErrorsAdmin, WebsiteAdmin } from "./PlatformWebsite";

const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
const day = (d: string | null | undefined) => (d ? new Date(d.length === 10 ? d + "T12:00:00" : d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
const BILLING: Record<string, [string, string]> = { trial: ["Trial", "orange"], active: ["Paying", "green"], past_due: ["Past due", "red"], cancelled: ["Cancelled", ""] };
const CODE: Record<string, [string, string]> = { active: ["Active", "green"], used: ["Used", ""], revoked: ["Revoked", "red"], expired: ["Expired", "orange"] };
const pill = (m: Record<string, [string, string]>, v: string) => <span className={`pill ${m[v]?.[1] ?? ""}`}>{m[v]?.[0] ?? v}</span>;
const toCents = (v: string) => (v.trim() === "" ? null : Math.round(Number(v.replace(/[$,\s]/g, "")) * 100));

function Panel({ title, sub, actions, children }: { title: string; sub?: string; actions?: ReactNode; children: ReactNode }) {
  return <div className="panel" style={{ marginBottom: 18 }}><div className="panel-head"><div><h2>{title}</h2>{sub && <span>{sub}</span>}</div>{actions}</div>{children}</div>;
}
function ShownOnce({ title, value, note }: { title: string; value: string; note: string }) {
  const toast = useToast();
  return (
    <div className="info-box" style={{ margin: "12px 20px" }}>
      <b>{title}</b> <small className="muted">{note}</small>
      <pre className="code-block">{value}</pre>
      <button className="btn sm" onClick={() => navigator.clipboard?.writeText(value).then(() => toast("Copied"), () => toast("Copy it by hand", "error"))}><Copy size={14} /> Copy</button>
    </div>
  );
}

export function PlatformConsole({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const [tab, setTab] = useState<"hotels" | "billing" | "support" | "website" | "codes" | "errors" | "activity">("hotels");
  const errs = useLoad<{ open: number }>("/platform/errors");
  const site = useLoad<{ open: number }>("/platform/requests");
  const open = useLoad<{ open: number }>("/platform/support?status=open");
  const pendingPay = useLoad<any[]>("/platform/payments?status=pending");
  return (
    <div style={{ minHeight: "100vh", background: "var(--background)" }}>
      <header className="topbar" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <div className="brand" style={{ border: 0, padding: 0 }}><div className="brandmark">1P</div><div><b>OnePMS</b><small>Super Admin</small></div></div>
        <span className="action-row"><small className="muted">{me.user.email}</small><button className="btn sm" onClick={onSignOut}><LogOut size={14} /> Sign out</button></span>
      </header>
      <main style={{ maxWidth: 1280, margin: "0 auto", padding: "24px 16px" }}>
        <nav className="subnav" aria-label="Super Admin">
          {([["hotels", "Hotels"], ["billing", "Billing"], ["support", "Support"], ["website", "Website"], ["codes", "Access codes"], ["errors", "Errors"], ["activity", "Activity"]] as const).map(([id, l]) => <a key={id} href="#/" className={`subnav-link ${tab === id ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab(id); }}>{l}{id === "support" && !!open.data?.open && <span className="count-badge">{open.data.open}</span>}{id === "website" && !!site.data?.open && <span className="count-badge" title="Website messages waiting">{site.data.open}</span>}{id === "errors" && !!errs.data?.open && <span className="count-badge" title="Server errors not fixed yet">{errs.data.open}</span>}{id === "billing" && !!pendingPay.data?.length && <span className="count-badge" title="Payments waiting for you to confirm">{pendingPay.data.length}</span>}</a>)}
        </nav>
        {tab === "hotels" && <Hotels />}
        {tab === "billing" && <BillingAdmin />}
        {tab === "support" && <SupportAdmin onChanged={open.reload} />}
        {tab === "website" && <WebsiteAdmin onChanged={site.reload} />}
        {tab === "codes" && <AccessCodes />}
        {tab === "errors" && <ErrorsAdmin onChanged={errs.reload} />}
        {tab === "activity" && <Activity />}
      </main>
    </div>
  );
}

// ================================================================ Hotels
function Hotels() {
  const { data, error, reload } = useLoad<any>("/platform/hotels");
  const [open, setOpen] = useState<string | null>(null);
  if (!data) return <Loading error={error} />;
  const t = data.totals;
  return (
    <>
      <div className="kpis report-kpis" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
        <div className="kpi"><div className="label">Hotels</div><div className="value">{t.hotels}</div></div>
        <div className="kpi"><div className="label">Active</div><div className="value">{t.active}</div></div>
        <div className="kpi"><div className="label">Suspended</div><div className="value">{t.suspended}</div></div>
        <div className="kpi"><div className="label">Monthly (paying + past due)</div><div className="value">{dollars(t.monthlyCents)}</div></div>
      </div>
      <Panel title="Hotel accounts" sub="One hotel per account. Click a hotel to manage billing, users and access." actions={<button className="btn sm" onClick={reload}><RefreshCw size={14} /> Refresh</button>}>
        {!data.hotels.length ? <div className="empty-note">No hotels yet. Create an access code and send it to your first hotel.</div> : (
          <SmartTable id="platform-1"><table className="data-table compact">
            <thead><tr><th>Hotel</th><th>Owner</th><th>Status</th><th>Billing</th><th className="num">Monthly</th><th>Paid through</th><th className="num">Users</th><th className="num">Rooms</th><th>Last sign-in</th><th>Joined</th></tr></thead>
            <tbody>{data.hotels.map((h: any) => (
              <tr key={h.id} style={{ cursor: "pointer" }} onClick={() => setOpen(h.id)}>
                <td><b>{h.name}</b><small className="muted" style={{ display: "block" }}>{[h.city, h.region].filter(Boolean).join(", ")} · {h.code}</small></td>
                <td>{h.owner ?? "—"}</td>
                <td>{h.status === "active" ? <span className="pill green">Active</span> : <span className="pill red" title={h.suspendReason ?? ""}>Suspended</span>}</td>
                <td>{pill(BILLING, h.billingStatus)}</td><td className="num">{h.planPriceCents != null ? dollars(h.planPriceCents) : "—"}</td><td>{day(h.paidThrough)}</td>
                <td className="num">{h.users}</td><td className="num">{h.rooms}</td><td>{when(h.lastLoginAt)}</td><td>{day(h.createdAt)}</td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </Panel>
      <Sheet open={!!open} wide onClose={() => { setOpen(null); reload(); }}>{open && <HotelDetail id={open} />}</Sheet>
    </>
  );
}

function HotelDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<any>(`/platform/hotels/${id}`);
  const dialog = useDialog();
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [temp, setTemp] = useState<{ email: string; password: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading error={error} />;
  const o = data.org;
  const v = f ?? { name: o.name, price: o.planPriceCents != null ? (o.planPriceCents / 100).toFixed(2) : "", billingStatus: o.billingStatus, paidThrough: o.paidThrough ?? "", billingNotes: o.billingNotes ?? "" };
  const run = async (fn: () => Promise<unknown>, ok: string) => { setBusy(true); try { await fn(); toast(ok); reload(); } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); } };
  const save = () => run(() => api("PUT", `/platform/hotels/${id}`, { name: v.name, planPriceCents: toCents(v.price), billingStatus: v.billingStatus, paidThrough: v.paidThrough || null, billingNotes: v.billingNotes || null }).then(() => setF(null)), "Saved");
  return (
    <div className="sheet-form">
      <h2>{o.name} {o.status === "active" ? <span className="pill green">Active</span> : <span className="pill red">Suspended</span>}</h2>
      <p className="muted">{data.property?.code} · {data.property?.timezone} · joined {day(o.createdAt)}{data.accessCode ? ` · signed up with code …${data.accessCode.codeHint} (${data.accessCode.label})` : ""}</p>
      {o.status === "suspended" && <div className="form-error">Suspended {when(o.suspendedAt)}: {o.suspendReason}</div>}

      <h3>Billing</h3>
      <div className="shr-grid">
        <Field label="Hotel name"><input value={v.name} onChange={(e) => setF({ ...v, name: e.target.value })} /></Field>
        <Field label="Monthly price (USD)" hint="Flat per hotel. Used for renewal emails."><input inputMode="decimal" value={v.price} onChange={(e) => setF({ ...v, price: e.target.value })} placeholder="199.00" /></Field>
        <Field label="Billing status"><select value={v.billingStatus} onChange={(e) => setF({ ...v, billingStatus: e.target.value })}><option value="trial">Trial</option><option value="active">Paying</option><option value="past_due">Past due</option><option value="cancelled">Cancelled</option></select></Field>
        <Field label="Paid through" hint="Moves forward by itself when you confirm a payment. Set it by hand for a free trial."><input type="date" value={v.paidThrough} onChange={(e) => setF({ ...v, paidThrough: e.target.value })} /></Field>
        <Field label="Notes" wide><textarea rows={2} value={v.billingNotes} onChange={(e) => setF({ ...v, billingNotes: e.target.value })} /></Field>
      </div>
      <div className="action-row" style={{ margin: "12px 0 20px", flexWrap: "wrap" }}>
        <button className="btn primary" disabled={!f || busy} onClick={save}>Save</button>
        {o.status === "active"
          ? <button className="btn danger" disabled={busy} onClick={async () => {
              const reason = await dialog.ask({ title: `Suspend ${o.name}?`, message: "Everyone at this hotel is signed out and can't sign in until you reactivate it. Their data is kept.", ok: "Suspend", danger: true, input: { label: "Reason (the hotel's staff see that the account is suspended)" } });
              if (reason) run(() => api("POST", `/platform/hotels/${id}/suspend`, { reason }), "Hotel suspended");
            }}>Suspend hotel</button>
          : <button className="btn" disabled={busy} onClick={() => run(() => api("POST", `/platform/hotels/${id}/reactivate`, {}), "Hotel reactivated")}>Reactivate hotel</button>}
      </div>

      <h3>Payments</h3>
      <RecordPayment id={id} name={o.name} priceCents={o.planPriceCents} billing={data.billing} onDone={reload} />
      <PaymentsTable rows={data.payments} onChange={reload} />

      <h3 style={{ marginTop: 20 }}>Users</h3>
      {temp && <ShownOnce title={`Temporary password for ${temp.email}`} value={temp.password} note="Shown once. They sign in with it (plus the emailed code) and must choose a new password." />}
      <SmartTable id="platform-2"><table className="data-table compact">
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th /></tr></thead>
        <tbody>{data.users.map((u: any) => (
          <tr key={u.id}>
            <td>{u.displayName}</td><td>{u.email}</td><td>{u.role}</td>
            <td>{u.isActive ? <span className="pill green">Active</span> : <span className="pill">Disabled</span>}{u.mustChangePassword && <small className="muted" style={{ display: "block" }}>must change password</small>}</td>
            <td>{when(u.lastLoginAt)}</td>
            <td><span className="action-row">
              <button className="btn sm" disabled={busy} onClick={async () => {
                if (!(await dialog.confirm({ title: `Reset ${u.email}'s password?`, message: "They're signed out everywhere. You get a temporary password to give them; they must choose a new one.", ok: "Reset password", danger: true }))) return;
                setBusy(true);
                try { const r = await api<{ temporaryPassword: string }>("POST", `/platform/users/${u.id}/reset-password`, {}); setTemp({ email: u.email, password: r.temporaryPassword }); reload(); }
                catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
              }}><KeyRound size={14} /> Reset password</button>
              <button className="btn sm" disabled={busy} onClick={() => run(() => api("POST", `/platform/users/${u.id}/sign-out`, {}), "Signed out everywhere")}>Sign out</button>
              <button className="btn sm" disabled={busy} onClick={() => run(() => api("POST", `/platform/users/${u.id}/active`, { active: !u.isActive }), u.isActive ? "User disabled" : "User enabled")}>{u.isActive ? "Disable" : "Enable"}</button>
            </span></td>
          </tr>
        ))}</tbody>
      </table></SmartTable>

      <h3 style={{ marginTop: 20 }}>Super Admin history for this hotel</h3>
      {!data.history.length ? <p className="muted">Nothing yet.</p> : <ul className="plain-list">{data.history.map((a: any) => <li key={a.id}>{when(a.createdAt)} · {a.action.replace("platform.", "").replace(/_/g, " ")}{a.after?.reason ? `: ${a.after.reason}` : ""}</li>)}</ul>}
    </div>
  );
}

// ================================================================ Billing
const leftText = (n: number | null) => (n == null ? "no paid period" : n < 0 ? `ended ${-n} day${n === -1 ? "" : "s"} ago` : n === 0 ? "ends today" : `${n} day${n === 1 ? "" : "s"} left`);

/** Money you received yourself (cash in hand, a Zelle you saw): recorded and confirmed at once. */
function RecordPayment({ id, name, priceCents, billing, onDone }: { id: string; name: string; priceCents: number | null; billing: any; onDone: () => void }) {
  const toast = useToast();
  const dialog = useDialog();
  const blank = { months: 1, method: "cash", amount: priceCents != null ? (priceCents / 100).toFixed(2) : "", reference: "", note: "" };
  const [f, setF] = useState(blank);
  const [busy, setBusy] = useState(false);
  const setMonths = (m: number) => setF({ ...f, months: m, amount: priceCents != null ? ((priceCents * m) / 100).toFixed(2) : f.amount });
  const save = async () => {
    const cents = toCents(f.amount);
    if (!cents || cents <= 0) { toast("Type the amount received", "error"); return; }
    if (!(await dialog.confirm({ title: `Record ${dollars(cents)} from ${name}?`, message: `${METHOD[f.method]} · ${f.months} month${f.months === 1 ? "" : "s"}. The paid-through date moves forward and the hotel gets a receipt email.`, ok: "Record payment" }))) return;
    setBusy(true);
    try {
      const r = await api<{ periodTo: string; reactivated: boolean }>("POST", `/platform/hotels/${id}/payments`, { amountCents: cents, method: f.method, months: f.months, reference: f.reference.trim() || null, note: f.note.trim() || null });
      toast(`Paid through ${day(r.periodTo)}${r.reactivated ? ". Hotel reactivated" : ""}`); setF(blank); onDone();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="form-section" style={{ padding: "0 0 12px" }}>
      <p className="muted" style={{ margin: "0 0 10px" }}>Paid through <b>{day(billing?.paidThrough)}</b> · {leftText(billing?.daysLeft ?? null)}. A new payment starts {day(billing?.nextStart)}.</p>
      <div className="form-grid">
        <Field label="Months"><select value={f.months} onChange={(e) => setMonths(Number(e.target.value))}>{Array.from({ length: 24 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{m}</option>)}</select></Field>
        <Field label="Amount (USD)"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Paid with"><select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>{Object.entries(METHOD).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Reference (optional)"><input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></Field>
      </div>
      <button className="btn primary" style={{ marginTop: 10 }} disabled={busy} onClick={save}><Plus size={16} /> Record payment received</button>
    </div>
  );
}

function PaymentsTable({ rows, onChange, showHotel }: { rows: any[]; onChange: () => void; showHotel?: boolean }) {
  const toast = useToast();
  const dialog = useDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (p: any, confirm: boolean) => {
    if (confirm) {
      if (!(await dialog.confirm({ title: `Confirm ${dollars(p.amountCents)} by ${METHOD[p.method]}?`, message: `Only confirm once you see the money${p.reference ? ` (reference ${p.reference})` : ""}. ${p.hotel ?? "The hotel"} is extended by ${p.months} month${p.months === 1 ? "" : "s"} and gets a receipt email.`, ok: "Confirm payment" }))) return;
    }
    const reason = confirm ? null : await dialog.ask({ title: "Reject this payment?", message: "The hotel gets an email with your reason. Their paid-through date doesn't change.", ok: "Reject", danger: true, input: { label: "Reason, e.g. not found in Venmo" } });
    if (!confirm && !reason) return;
    setBusy(p.id);
    try {
      if (confirm) { const r = await api<{ periodTo: string }>("POST", `/platform/payments/${p.id}/confirm`, {}); toast(`Confirmed. Paid through ${day(r.periodTo)}`); }
      else { await api("POST", `/platform/payments/${p.id}/reject`, { reason }); toast("Rejected. The hotel was emailed"); }
      onChange();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(null); }
  };
  if (!rows.length) return <div className="empty-note" style={{ padding: 24 }}>No payments yet.</div>;
  return (
    <SmartTable id="platform-3"><table className="data-table compact">
      <thead><tr><th>Date</th>{showHotel && <th>Hotel</th>}<th className="num">Amount</th><th>Paid with</th><th className="num">Months</th><th>Covers</th><th>Status</th><th className="num" /></tr></thead>
      <tbody>{rows.map((p) => (
        <tr key={p.id}>
          <td>{when(p.createdAt)}{p.reportedBy && <small className="muted" style={{ display: "block" }}>by {p.reportedBy}</small>}</td>
          {showHotel && <td><b>{p.hotel}</b></td>}
          <td className="num">{dollars(p.amountCents)}</td>
          <td>{METHOD[p.method] ?? p.method}{p.reference && <small className="muted" style={{ display: "block" }}>{p.reference}</small>}{p.note && <small className="muted" style={{ display: "block" }}>{p.note}</small>}
            {p.hasProof && <a className="proof-link" href={`/api/platform/payments/${p.id}/proof`} target="_blank" rel="noreferrer"><img src={`/api/platform/payments/${p.id}/proof`} alt="Payment screenshot" loading="lazy" />View screenshot</a>}</td>
          <td className="num">{p.months}</td>
          <td>{p.periodFrom ? `${day(p.periodFrom)} – ${day(p.periodTo)}` : "—"}</td>
          <td>{pill(PAY_STATUS, p.status)}{p.rejectReason && <small className="muted" style={{ display: "block" }}>{p.rejectReason}</small>}</td>
          <td className="num">{p.status === "pending" && <span className="row-actions">
            <button className="btn sm primary" disabled={busy === p.id} onClick={() => act(p, true)}><Check size={14} /> Confirm</button>
            <button className="btn sm" disabled={busy === p.id} onClick={() => act(p, false)}><X size={14} /> Reject</button>
          </span>}</td>
        </tr>
      ))}</tbody>
    </table></SmartTable>
  );
}

function BillingAdmin() {
  const [status, setStatus] = useState("pending");
  const pays = useLoad<any[]>(`/platform/payments?status=${status}`);
  const hotels = useLoad<any>("/platform/hotels");
  return (
    <>
      <Panel title="Payments" sub="Hotels report payments here after paying you. Confirm once you see the money." actions={
        <span className="action-row">
          <select className="select-sm" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Show"><option value="pending">Waiting to confirm</option><option value="confirmed">Confirmed</option><option value="rejected">Rejected</option><option value="all">All</option></select>
          <button className="btn sm" onClick={pays.reload}><RefreshCw size={14} /> Refresh</button>
        </span>}>
        {!pays.data ? <Loading error={pays.error} /> : <PaymentsTable rows={pays.data} showHotel onChange={() => { pays.reload(); hotels.reload(); }} />}
      </Panel>
      <Panel title="Renewals" sub="Hotels by paid-through date. Renewal emails go out automatically before the end.">
        {!hotels.data ? <Loading error={hotels.error} /> : <RenewalsTable hotels={hotels.data.hotels} />}
      </Panel>
      <BillingSettingsPanel />
    </>
  );
}

function RenewalsTable({ hotels }: { hotels: any[] }) {
  const today = new Date().toISOString().slice(0, 10);
  const left = (d: string | null) => (d ? Math.round((new Date(d + "T00:00:00Z").getTime() - new Date(today + "T00:00:00Z").getTime()) / 86_400_000) : null);
  const rows = [...hotels].filter((h) => h.billingStatus !== "cancelled").sort((a, b) => (a.paidThrough ?? "9999").localeCompare(b.paidThrough ?? "9999"));
  if (!rows.length) return <div className="empty-note" style={{ padding: 24 }}>No hotels yet.</div>;
  return (
    <SmartTable id="platform-4"><table className="data-table compact">
      <thead><tr><th>Hotel</th><th>Owner</th><th className="num">Monthly</th><th>Paid through</th><th>Left</th><th>Billing</th><th>Account</th></tr></thead>
      <tbody>{rows.map((h) => { const n = left(h.paidThrough); return (
        <tr key={h.id}>
          <td><b>{h.name}</b></td><td>{h.owner ?? "—"}</td><td className="num">{h.planPriceCents != null ? dollars(h.planPriceCents) : "—"}</td>
          <td>{day(h.paidThrough)}</td>
          <td>{n == null ? "—" : <span className={`pill ${n < 0 ? "red" : n <= 7 ? "orange" : "green"}`}>{leftText(n)}</span>}</td>
          <td>{pill(BILLING, h.billingStatus)}</td>
          <td>{h.status === "active" ? <span className="pill green">Active</span> : <span className="pill red" title={h.suspendReason ?? ""}>Suspended</span>}</td>
        </tr>); })}</tbody>
    </table></SmartTable>
  );
}

function BillingSettingsPanel() {
  const { data, error, reload } = useLoad<any>("/platform/billing/settings");
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading error={error} />;
  const v = f ?? { ...data, reminderDays: String(data.reminderDays), suspendAfterDays: data.suspendAfterDays == null ? "" : String(data.suspendAfterDays) };
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...v, [k]: e.target.value });
  const save = async () => {
    setBusy(true);
    try {
      await api("PUT", "/platform/billing/settings", {
        cashAppTag: v.cashAppTag, venmoHandle: v.venmoHandle, zelleContact: v.zelleContact, cashNote: v.cashNote, otherNote: v.otherNote,
        reminderDays: Number(v.reminderDays) || 7, billingEmail: v.billingEmail.trim(), suspendAfterDays: v.suspendAfterDays === "" ? null : Number(v.suspendAfterDays),
      });
      toast("Billing settings saved"); setF(null); reload();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <Panel title="How hotels pay you" sub="Shown to hotels on their subscription page and in reminder emails. Leave a method blank to hide it.">
      <div className="form-section">
        <div className="form-grid">
          <Field label="Cash App $cashtag"><input value={v.cashAppTag} onChange={set("cashAppTag")} placeholder="$YourName" /></Field>
          <Field label="Venmo username"><input value={v.venmoHandle} onChange={set("venmoHandle")} placeholder="@your-name" /></Field>
          <Field label="Zelle email or phone"><input value={v.zelleContact} onChange={set("zelleContact")} placeholder="pay@onedashboard.info" /></Field>
          <Field label="Cash (how to pay)"><input value={v.cashNote} onChange={set("cashNote")} placeholder="In person to Dev" /></Field>
          <Field label="Other (optional)" wide><input value={v.otherNote} onChange={set("otherNote")} placeholder="e.g. check payable to …" /></Field>
        </div>
        <h3>Reminders</h3>
        <div className="form-grid">
          <Field label="Email before end (days)" hint="To the hotel Owner and you."><input type="number" min={1} max={60} value={v.reminderDays} onChange={set("reminderDays")} /></Field>
          <Field label="Also email (optional)" hint="Besides your Super Admin login."><input type="email" value={v.billingEmail} onChange={set("billingEmail")} placeholder="billing@onedashboard.info" /></Field>
          <Field label="Auto-suspend after (days)" hint="Blank = never. Reactivates when paid."><input type="number" min={0} max={90} value={v.suspendAfterDays} onChange={set("suspendAfterDays")} placeholder="Never" /></Field>
        </div>
        <button className="btn primary" style={{ marginTop: 14 }} disabled={!f || busy} onClick={save}>Save billing settings</button>
      </div>
    </Panel>
  );
}

// ================================================================ Access codes
function AccessCodes() {
  const { data, error, reload } = useLoad<any[]>("/platform/access-codes");
  const dialog = useDialog();
  const toast = useToast();
  const [f, setF] = useState({ label: "", email: "", price: "", expiresDays: "14" });
  const [made, setMade] = useState<{ code: string; label: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const r = await api<{ code: string }>("POST", "/platform/access-codes", { label: f.label, email: f.email.trim() || null, planPriceCents: toCents(f.price), expiresDays: Number(f.expiresDays) || 14 });
      setMade({ code: r.code, label: f.label }); setF({ label: "", email: "", price: "", expiresDays: "14" }); reload();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <>
      <Panel title="New access code" sub="Send it to the hotel. They enter it on the sign-in page → Create your hotel account. Each code works once.">
        <div className="form-section">
          <div className="shr-grid">
            <Field label="For (hotel)"><input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="Budget Inn Dallas" /></Field>
            <Field label="Only this email (optional)"><input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} placeholder="owner@hotel.com" /></Field>
            <Field label="Monthly price (USD)" hint="Copied to the hotel's billing."><input inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} placeholder="199.00" /></Field>
            <Field label="Expires after (days)"><input type="number" min={1} max={365} value={f.expiresDays} onChange={(e) => setF({ ...f, expiresDays: e.target.value })} /></Field>
          </div>
          <button className="btn primary" style={{ marginTop: 12 }} disabled={busy || f.label.trim().length < 2} onClick={create}><Plus size={16} /> Create access code</button>
        </div>
        {made && <ShownOnce title={`Access code for ${made.label}`} value={made.code} note="Shown once: copy it now. Only a scrambled copy is kept." />}
      </Panel>
      <Panel title="Access codes" sub="Revoking a used code suspends the hotel that signed up with it.">
        {!data ? <Loading error={error} /> : !data.length ? <div className="empty-note">No access codes yet.</div> : (
          <SmartTable id="platform-5"><table className="data-table compact">
            <thead><tr><th>Code</th><th>For</th><th>Email</th><th className="num">Monthly</th><th>Status</th><th>Hotel</th><th>Expires</th><th>Created</th><th /></tr></thead>
            <tbody>{data.map((c) => (
              <tr key={c.id}>
                <td className="mono">…{c.codeHint}</td><td>{c.label}</td><td>{c.email ?? "Any"}</td><td className="num">{c.planPriceCents != null ? dollars(c.planPriceCents) : "—"}</td>
                <td>{pill(CODE, c.status)}{c.revokeReason && <small className="muted" style={{ display: "block" }}>{c.revokeReason}</small>}</td>
                <td>{c.hotel ? <>{c.hotel} {c.hotelStatus === "suspended" && <span className="pill red">Suspended</span>}</> : "—"}</td>
                <td>{day(c.expiresAt)}</td><td>{day(c.createdAt)}</td>
                <td>{c.status !== "revoked" && <button className="btn sm danger" onClick={async () => {
                  const reason = await dialog.ask({ title: "Revoke this access code?", message: c.organizationId ? `${c.hotel} signed up with it: revoking suspends that hotel (everyone is signed out).` : "It can no longer be used to sign up.", ok: "Revoke", danger: true, input: { label: "Reason" } });
                  if (!reason) return;
                  try { const r = await api<{ suspended: boolean }>("POST", `/platform/access-codes/${c.id}/revoke`, { reason }); toast(r.suspended ? "Revoked; hotel suspended" : "Revoked"); reload(); } catch (e: any) { toast(e.message, "error"); }
                }}>Revoke</button>}</td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </Panel>
    </>
  );
}

// ================================================================ Activity
function Activity() {
  const { data, error } = useLoad<any[]>("/platform/activity");
  return (
    <Panel title="Super Admin activity" sub="Every access code, suspension, password reset and billing change.">
      {!data ? <Loading error={error} /> : !data.length ? <div className="empty-note">Nothing yet.</div> : (
        <SmartTable id="platform-6"><table className="data-table compact">
          <thead><tr><th>Time</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>
          <tbody>{data.map((a) => (
            <tr key={a.id}><td>{when(a.createdAt)}</td><td>{a.actor ?? "—"}</td><td>{a.action.replace("platform.", "").replace(/_/g, " ")}</td>
              <td className="wrap" style={{ maxWidth: 480 }}><small className="muted">{a.after ? Object.entries(a.after).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(" · ") : ""}</small></td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </Panel>
  );
}

// ================================================================ Support
const TOPIC_LABEL: Record<string, string> = { question: "Question", problem: "Something isn't working", billing: "Billing", feature: "Idea", other: "Other" };
const SUPPORT_STATUS: Record<string, [string, string]> = { open: ["Open", "orange"], answered: ["Answered", "green"], closed: ["Closed", ""] };

/** Requests from hotel staff: read, reply by email, then mark answered or closed. */
function SupportAdmin({ onChanged }: { onChanged: () => void }) {
  const [status, setStatus] = useState("open");
  const [openId, setOpenId] = useState<string | null>(null);
  const { data, error, reload } = useLoad<{ open: number; rows: any[] }>(`/platform/support?status=${status}`);
  const toast = useToast();
  const dialog = useDialog();
  const update = async (r: any, patch: object, msg: string) => {
    try { await api("PATCH", `/platform/support/${r.id}`, patch); toast(msg); reload(); onChanged(); } catch (e: any) { toast(e.message, "error"); }
  };
  const note = async (r: any) => {
    const t = await dialog.ask({ title: "Note for the hotel", message: "Shown to them next to their request (for example what you did). Reply by email as usual.", input: { multiline: true, required: false }, ok: "Save note" });
    if (t !== null) update(r, { adminNote: t || null, status: r.status === "open" ? "answered" : r.status }, "Note saved");
  };
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Support requests</h2><span>{data ? `${data.open} open` : "…"} · you also get each one by email.</span></div>
        <div className="seg">{[["open", "Open"], ["answered", "Answered"], ["closed", "Closed"], ["all", "All"]].map(([k, l]) => <button key={k} className={status === k ? "active" : ""} onClick={() => setStatus(k!)}>{l}</button>)}</div>
      </div>
      {!data ? <Loading error={error} /> : !data.rows.length ? <div className="empty-note">No {status === "all" ? "" : status} requests.</div> : (
        <SmartTable id="platform-support" placeholder="Search name, hotel, message">
          <table className="data-table compact">
            <thead><tr><th>Sent</th><th>From</th><th>Hotel</th><th>Topic</th><th>Message</th><th>Status</th><th data-nosort /></tr></thead>
            <tbody>{data.rows.map((r) => (
              <tr key={r.id}>
                <td data-sort={r.createdAt}>{new Date(r.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                <td><b>{r.firstName} {r.lastName}</b><a style={{ display: "block" }} href={`mailto:${r.email}?subject=${encodeURIComponent("OnePMS support")}`}>{r.email}</a>{r.phone && <small className="muted" style={{ display: "block" }}>{r.phone}</small>}</td>
                <td>{r.hotel ?? "—"}{r.hotelCode && <small className="muted" style={{ display: "block" }}>{r.hotelCode}</small>}</td>
                <td>{TOPIC_LABEL[r.topic] ?? r.topic}</td>
                <td className="cell-wrap" style={{ maxWidth: 420 }}>
                  <button type="button" className="msg-preview" onClick={() => setOpenId(r.id)} title="Open the full message">{r.reason.length > 180 ? `${r.reason.slice(0, 180)}…` : r.reason}</button>
                  {r.replies > 0 && <small className="muted" style={{ display: "block" }}>{r.replies} repl{r.replies === 1 ? "y" : "ies"}</small>}
                  {r.hasScreenshot && <a className="proof-link" href={`/api/support/${r.id}/screenshot`} target="_blank" rel="noreferrer"><img src={`/api/support/${r.id}/screenshot`} alt="Screenshot" loading="lazy" />Open screenshot</a>}
                  {r.adminNote && <small className="muted" style={{ display: "block", marginTop: 4 }}>Your note: {r.adminNote}</small>}</td>
                <td><span className={`pill ${SUPPORT_STATUS[r.status]?.[1] ?? ""}`}>{SUPPORT_STATUS[r.status]?.[0] ?? r.status}</span></td>
                <td className="num"><span className="row-actions">
                  <button className="btn sm primary" onClick={() => setOpenId(r.id)}>Open & reply</button>
                  <button className="btn sm" onClick={() => note(r)}>Note</button>
                  {r.status === "open" && <button className="btn sm" onClick={() => update(r, { status: "answered" }, "Marked answered")}><Check size={14} /> Answered</button>}
                  {r.status !== "closed" ? <button className="btn sm" onClick={() => update(r, { status: "closed" }, "Closed")}>Close</button>
                    : <button className="btn sm" onClick={() => update(r, { status: "open" }, "Reopened")}>Reopen</button>}
                </span></td>
              </tr>
            ))}</tbody>
          </table>
        </SmartTable>
      )}
      <Sheet open={!!openId} onClose={() => setOpenId(null)} wide>{openId && <SupportThread id={openId} admin onChanged={() => { reload(); onChanged(); }} />}</Sheet>
    </div>
  );
}
