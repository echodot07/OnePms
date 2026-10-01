/**
 * Settings → Email: the email server (SMTP) and who gets the night audit
 * report after every Close day.
 */
import { useEffect, useState, type FormEvent } from "react";
import { Mail, Plus, Send, X } from "lucide-react";
import { api } from "../api";
import { Field, Loading, Switch, useDialog, useLoad, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const PROVIDERS = [
  { id: "gmail", label: "Gmail / Google Workspace", host: "smtp.gmail.com", port: 465, secure: true, help: "Username = your whole Gmail address (name@gmail.com). Turn on 2-Step Verification, then make an app password at myaccount.google.com/apppasswords and paste the 16 letters below (spaces are fine). Use the same address as the From address." },
  { id: "outlook", label: "Outlook / Microsoft 365", host: "smtp.office365.com", port: 587, secure: false, help: "Use your full email address as the username. If sign-in is refused, ask your IT admin to allow SMTP for this mailbox, or use an app password." },
  { id: "other", label: "Other", host: "", port: 587, secure: false, help: "Your email provider lists these as 'SMTP' or 'outgoing mail' settings." },
];

/** Google/Microsoft app passwords: 16 letters, often shown in groups of 4. */
const looksLikeAppPassword = (v: string | null | undefined) => !!v && !v.includes("@") && /^[a-z]{4}\s?[a-z]{4}\s?[a-z]{4}\s?[a-z]{4}$/i.test(v.trim());

const STATUS: Record<string, [string, string]> = {
  sent: ["Sent", "green"], failed: ["Failed", "red"], not_configured: ["Not set up", "orange"], pending: ["Waiting", ""], sending: ["Sending", "blue"],
};

export function EmailTab() {
  const { data, error, reload } = useLoad<any>("/settings/email");
  const toast = useToast();
  const dialog = useDialog();
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data) setF({ ...data.settings, emails: [...data.settings.auditReportRecipients], newEmail: "", smtpPassword: "", reports: { ...data.reports } });
  }, [data]);
  if (!f) return <Loading error={error} />;

  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const provider = PROVIDERS.find((p) => p.host && p.host === f.smtpHost) ?? PROVIDERS[2]!;
  // Typed-but-not-added address counts too, so it isn't lost on Save.
  const recipients: string[] = [...new Set([...f.emails, ...String(f.newEmail).split(/[\s,;]+/)].map((x: string) => x.trim().toLowerCase()).filter(Boolean))];
  const addEmail = () => {
    const add = String(f.newEmail).split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!add.length) return;
    const bad = add.find((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
    if (bad) return toast(`"${bad}" isn't a valid email address`, "error");
    setF({ ...f, emails: [...new Set([...f.emails, ...add])].slice(0, 20), newEmail: "" });
  };
  const toggleReport = (id: string, on: boolean) => {
    const cur: string[] = f.reports.reports;
    const next = on ? [...cur, id] : cur.filter((x) => x !== id);
    if (!next.length) return toast("Keep at least one report", "error");
    setF({ ...f, reports: { ...f.reports, reports: next } });
  };

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    try {
      await api("PUT", "/settings/email", {
        auditReportEnabled: f.auditReportEnabled, auditReportRecipients: recipients,
        smtpHost: f.smtpHost?.trim() || null, smtpPort: Number(f.smtpPort) || 587, smtpSecure: !!f.smtpSecure,
        smtpUser: f.smtpUser?.trim() || null, fromAddress: f.fromAddress?.trim() || null, fromName: f.fromName?.trim() || null,
        ...(f.smtpPassword ? { smtpPassword: f.smtpPassword } : {}),
        reports: f.reports,
      });
      toast("Email settings saved");
      reload();
      return true;
    } catch (err: any) { toast(err.message, "error"); return false; } finally { setBusy(false); }
  };

  const test = async () => {
    const to = await dialog.ask({
      title: "Send a test email",
      message: "OnePMS sends yesterday's night audit report now, so you can check it arrives. Your settings are saved first.",
      ok: "Send test", input: { label: "Send to", placeholder: recipients[0] ?? "you@example.com", required: false },
    });
    if (to === null || !(await save())) return;
    setBusy(true);
    try {
      const r = await api<any>("POST", "/settings/email/test", to ? { to: to.split(/[\s,;]+/).filter(Boolean) } : {});
      toast(`Test sent to ${r.to.join(", ")}. Check the inbox (and spam).`);
    } catch (err: any) { toast(err.message, "error"); } finally { setBusy(false); reload(); }
  };

  return (
    <form onSubmit={save}>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Night audit report</h2><span>Sent by email after every Close day (the button or the automatic run).</span></div></div>
        <div className="form-section">
          <div className="switch-row">
            <Switch label="Email the night audit report" on={f.auditReportEnabled} onChange={(v) => setF({ ...f, auditReportEnabled: v })} />
            <div><b>{f.auditReportEnabled ? "On" : "Off"}</b><small>Sends the reports ticked below to everyone in the list.</small></div>
          </div>
          <div className="form-grid" style={{ marginTop: 14 }}>
            <Field label={`Send to (${f.emails.length} of 20)`} wide hint="Add as many addresses as you need, one at a time (or paste several separated by commas).">
              <div className="email-chips">
                {f.emails.map((x: string) => (
                  <span key={x} className="email-chip">{x}<button type="button" aria-label={`Remove ${x}`} title="Remove" onClick={() => setF({ ...f, emails: f.emails.filter((y: string) => y !== x) })}><X size={13} /></button></span>
                ))}
                {!f.emails.length && <span className="muted">No one yet.</span>}
              </div>
              <div className="with-btn" style={{ maxWidth: 520, marginTop: 8 }}>
                <input type="email" value={f.newEmail} placeholder="manager@example.com" onChange={set("newEmail")} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addEmail(); } }} />
                <button type="button" className="btn" disabled={!String(f.newEmail).trim() || f.emails.length >= 20} onClick={addEmail}><Plus size={16} /> Add email</button>
              </div>
            </Field>
          </div>
        </div>
        <div className="form-section">
          <h3>Reports to send <span>{f.reports.reports.length} picked</span></h3>
          <div className="report-pick">
            {data.reportChoices.map((c: any) => (
              <label key={c.id} className="check" title={c.description}>
                <input type="checkbox" checked={f.reports.reports.includes(c.id)} onChange={(e) => toggleReport(c.id, e.target.checked)} /> {c.title}
              </label>
            ))}
          </div>
          <div className="chk-row" style={{ marginTop: 12 }}>
            <span className="muted">Attach reports as</span>
            <label className="check"><input type="checkbox" checked={f.reports.attachPdf} onChange={(e) => setF({ ...f, reports: { ...f.reports, attachPdf: e.target.checked } })} /> PDF (printed layout)</label>
            <label className="check"><input type="checkbox" checked={f.reports.attachCsv} onChange={(e) => setF({ ...f, reports: { ...f.reports, attachCsv: e.target.checked } })} /> CSV (classic layout)</label>
          </div>
          <div className="action-row" style={{ marginTop: 10 }}>
            <button type="button" className="btn sm" onClick={() => setF({ ...f, reports: { ...f.reports, reports: data.reportChoices.map((c: any) => c.id) } })}>Pick all</button>
            <button type="button" className="btn sm" onClick={() => setF({ ...f, reports: { ...f.reports, reports: ["summary"] } })}>Summary only</button>
          </div>
        </div>
      </div>

      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Email server (SMTP)</h2><span>The mailbox OnePMS sends from.</span></div></div>
        <div className="form-section">
          <div className="form-grid">
            <Field label="Provider">
              <select value={provider.id} onChange={(e) => {
                const p = PROVIDERS.find((x) => x.id === e.target.value)!;
                setF({ ...f, smtpHost: p.host || f.smtpHost, smtpPort: p.port, smtpSecure: p.secure });
              }}>{PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
            </Field>
            <Field label="Server"><input value={f.smtpHost ?? ""} onChange={set("smtpHost")} placeholder="smtp.example.com" /></Field>
            <Field label="Port"><input type="number" min={1} max={65535} value={f.smtpPort} onChange={set("smtpPort")} /></Field>
            <Field label="Security">
              <select value={f.smtpSecure ? "ssl" : "starttls"} onChange={(e) => setF({ ...f, smtpSecure: e.target.value === "ssl" })}>
                <option value="ssl">SSL (port 465)</option><option value="starttls">STARTTLS (port 587)</option>
              </select>
            </Field>
            <Field label="Username (email)">
              <input type="email" value={f.smtpUser ?? ""} onChange={set("smtpUser")} autoComplete="off" placeholder={f.fromAddress || "night-audit@gmail.com"} />
            </Field>
            <Field label="Password">
              <input type="password" value={f.smtpPassword} onChange={set("smtpPassword")} autoComplete="new-password" placeholder={f.passwordSaved ? "Saved · leave blank to keep" : "App password"} />
            </Field>
            <Field label="From address"><input type="email" value={f.fromAddress ?? ""} onChange={set("fromAddress")} placeholder={f.smtpUser || "night-audit@yourhotel.com"} /></Field>
            <Field label="From name"><input value={f.fromName ?? ""} onChange={set("fromName")} placeholder="Welcome Suites Hazelwood" /></Field>
          </div>
          {looksLikeAppPassword(f.smtpUser) && (
            <div className="form-error" style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <span style={{ flex: 1 }}>That looks like the app password. It goes in <b>Password</b>. The username is the full email address.</span>
              <button type="button" className="btn sm" onClick={() => setF({ ...f, smtpPassword: f.smtpUser, smtpUser: f.fromAddress || "" })}>Move to Password</button>
            </div>
          )}
          <div className="info-box" style={{ marginTop: 14 }}><b>{provider.label}:</b> {provider.help} The password is stored encrypted and never shown again.</div>
        </div>
        <div className="form-section" style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="btn" disabled={busy || !f.smtpHost} onClick={test}><Send size={16} /> Send test email</button>
          <button type="submit" className="btn primary" disabled={busy}><Mail size={16} /> Save email settings</button>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head"><h2>Recent emails</h2><span>Failed reports are tried again every 15 minutes (5 tries). Resend any day from Night Audit.</span></div>
        {!data.history.length ? <div className="empty-note">Nothing sent yet.</div> : (
          <SmartTable id="settingsemail-1"><table className="data-table compact">
            <thead><tr><th>When</th><th>What</th><th>To</th><th>Status</th><th>Problem</th></tr></thead>
            <tbody>{data.history.map((h: any) => {
              const [label, cls] = STATUS[h.status] ?? [h.status, ""];
              return (
                <tr key={h.id}>
                  <td>{new Date(h.sentAt ?? h.lastAttemptAt ?? h.createdAt).toLocaleString()}</td>
                  <td>{h.kind === "test" ? "Test email" : `Night audit ${h.businessDate}`}</td>
                  <td>{h.recipients.join(", ") || "—"}</td>
                  <td><span className={`pill ${cls}`}>{label}</span></td>
                  <td style={{ whiteSpace: "normal", maxWidth: 360 }}>{h.lastError ?? ""}</td>
                </tr>
              );
            })}</tbody>
          </table></SmartTable>
        )}
      </div>
    </form>
  );
}
