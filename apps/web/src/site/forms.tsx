import { useState, type FormEvent } from "react";
import { CheckCircle2, CircleAlert } from "lucide-react";
import { A, useSite } from "./main";
import { useCaptcha } from "../captcha";

type Kind = "contact" | "privacy";
const TOPICS = {
  contact: [["sales", "Sales / demo"], ["support", "Help with OnePMS"], ["billing", "Billing"], ["legal", "Legal / copyright"], ["other", "Other"]],
  privacy: [["access", "See my data"], ["export", "Download my data"], ["correct", "Correct my data"], ["delete", "Delete my data"], ["opt_out", "Stop marketing email"], ["other", "Other"]],
} as const;

function RequestForm({ kind }: { kind: Kind }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [reference, setReference] = useState("");
  const [captchaBox, captchaToken, captchaOn, resetCaptcha] = useCaptcha();
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); setBusy(true); setError("");
    const form = e.currentTarget, data = Object.fromEntries(new FormData(form));
    try {
      const response = await fetch("/api/public/requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...data, kind, consent: data.consent === "on", captchaToken }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || result.error || "We could not send your request.");
      setReference(result.reference); form.reset();
    } catch (err) { setError(err instanceof Error ? err.message : "We could not send your request."); resetCaptcha(); }
    finally { setBusy(false); }
  };
  if (reference) return <div className="form-ok" role="status"><CheckCircle2 size={20} aria-hidden="true" /> <strong>Request received.</strong> Keep reference <strong>{reference}</strong>. We’ll reply by email.</div>;
  return <form className="form" onSubmit={submit}>
    <div className="field"><label htmlFor="topic">What is this about?</label><select id="topic" name="topic" required defaultValue=""><option value="" disabled>Choose one</option>{TOPICS[kind].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
    <div className="field"><label htmlFor="name">Your name</label><input id="name" name="name" autoComplete="name" maxLength={100} required /></div>
    <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" autoComplete="email" maxLength={200} required /></div>
    <div className="field"><label htmlFor="phone">Phone <span className="hint">(optional)</span></label><input id="phone" name="phone" type="tel" autoComplete="tel" maxLength={40} /></div>
    <div className="field"><label htmlFor="hotelName">Hotel name <span className="hint">(optional)</span></label><input id="hotelName" name="hotelName" autoComplete="organization" maxLength={120} /></div>
    <div className="field hp" aria-hidden="true"><label htmlFor="website">Website</label><input id="website" name="website" tabIndex={-1} autoComplete="off" /></div>
    <div className="field"><label htmlFor="message">Details</label><textarea id="message" name="message" minLength={5} maxLength={4000} required /></div>
    <label className="check"><input name="consent" type="checkbox" required /><span>I agree that OnePMS may use these details to answer my request. See the <A to="/privacy">Privacy policy</A>.</span></label>
    {captchaBox}
    {error && <div className="form-error" role="alert"><CircleAlert size={18} aria-hidden="true" /> {error}</div>}
    <button className="btn primary" type="submit" disabled={busy || (captchaOn && !captchaToken)}>{busy ? "Sending…" : "Send request"}</button>
  </form>;
}

export function ContactPage() { const site = useSite(); return <main id="main" className="doc" tabIndex={-1}><div className="wrap"><article className="doc-body"><h1>Contact us</h1><p>Ask about a demo, support, billing, legal concerns, or anything else. We use the information below only to answer you.</p>{site.contactEmail && <p>Email: <a href={`mailto:${site.contactEmail}`}>{site.contactEmail}</a></p>}<RequestForm kind="contact" /></article></div></main>; }
export function PrivacyRequestPage() { return <main id="main" className="doc" tabIndex={-1}><div className="wrap"><article className="doc-body"><h1>Privacy request</h1><p>Ask to access, export, correct, or delete personal information, or opt out of marketing. We may verify your identity before acting and aim to respond within 30 days.</p><RequestForm kind="privacy" /></article></div></main>; }
export function StatusPage() { const site = useSite(); const rows = ["OnePMS web app", "Public booking pages", "Night audit jobs", "Email delivery", "Shift4 and CRS connectors"]; return <main id="main" className="doc" tabIndex={-1}><div className="wrap"><article className="doc-body"><h1>System status</h1>{site.statusNote ? <div className="callout warn">{site.statusNote}</div> : <div className="callout">No current maintenance or service notice.</div>}<p className="doc-meta">This page reports notices published by the OnePMS team. Connected providers may have separate status pages.</p>{rows.map((r) => <div className="status-row" key={r}><span>{r}</span><span className={`pill ${site.statusNote ? "amber" : "green"}`}>{site.statusNote ? "Check notice" : "No notice"}</span></div>)}</article></div></main>; }
