/**
 * The hotel's OnePMS subscription: paid through, how to pay (cash, Cash App,
 * Venmo, Zelle), "I paid" reports (confirmed by OnePMS) and history.
 * Also the reminder banner shown near the end of the paid period.
 */
import { useState } from "react";
import { CircleAlert, Copy, Send } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";
import { ShotPicker, type Shot } from "./Support";

const day = (d: string | null | undefined) => (d ? new Date(d.length === 10 ? d + "T12:00:00" : d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
export const METHOD: Record<string, string> = { cash: "Cash", cash_app: "Cash App", venmo: "Venmo", zelle: "Zelle", other: "Other" };
const PM_MARK: Record<string, string> = { cash_app: "$", venmo: "V", zelle: "Z", cash: "💵", other: "…" };
export const PAY_STATUS: Record<string, [string, string]> = { pending: ["Waiting for OnePMS", "orange"], confirmed: ["Confirmed", "green"], rejected: ["Not confirmed", "red"] };
const leftText = (n: number | null) => (n == null ? "" : n < 0 ? `ended ${-n} day${n === -1 ? "" : "s"} ago` : n === 0 ? "ends today" : n === 1 ? "ends tomorrow" : `ends in ${n} days`);

/** "Your subscription ends in 5 days" across the top, for people who can pay. */
export function BillingBanner() {
  const { can } = useMe();
  const { data } = useLoad<any>(can("settings.property") ? "/billing/status" : null);
  if (!data?.show) return null;
  const expired = data.level === "expired";
  return (
    <div className={`billing-banner ${expired ? "bad" : ""}`} role="status">
      <CircleAlert size={16} />
      <span><b>Your OnePMS subscription {leftText(data.daysLeft)}</b> (paid through {day(data.paidThrough)}). {expired ? "Please renew now." : "Renew to keep using OnePMS."}</span>
      <a className="btn sm primary" href="#/settings/billing">Renew</a>
    </div>
  );
}

export function BillingTab() {
  const { data, error, reload } = useLoad<any>("/billing");
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [shot, setShot] = useState<Shot | null>(null);
  if (!data) return <Loading error={error} />;
  const price = data.planPriceCents as number | null;
  const methods: string[] = [...new Set([...data.howToPay.map((p: any) => p.method), "other"])];
  const v = f ?? { months: 1, method: methods[0], amount: price != null ? (price / 100).toFixed(2) : "", reference: "", note: "" };
  const setMonths = (m: number) => setF({ ...v, months: m, amount: price != null ? ((price * m) / 100).toFixed(2) : v.amount });
  const pending = data.payments.filter((p: any) => p.status === "pending").length;
  const submit = async () => {
    const cents = Math.round(Number(String(v.amount).replace(/[$,\s]/g, "")) * 100);
    if (!(cents > 0)) { toast("Type the amount you paid", "error"); return; }
    setBusy(true);
    try {
      await api("POST", "/billing/payments", { amountCents: cents, method: v.method, months: Number(v.months), reference: v.reference.trim() || null, note: v.note.trim() || null,
        screenshot: shot ? { contentType: shot.contentType, dataBase64: shot.dataBase64 } : null });
      toast("Thanks! OnePMS will check your payment and email you."); setF(null); setShot(null); reload();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const tone = data.level === "expired" ? "red" : data.level === "soon" ? "orange" : "green";
  return (
    <>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Your OnePMS subscription</h2><span>{data.hotel}</span></div>
          <span className={`pill ${tone}`}>{data.level === "none" ? (data.billingStatus === "trial" ? "Trial" : "No paid period yet") : data.level === "expired" ? "Ended" : data.level === "soon" ? "Ends soon" : "Paid"}</span></div>
        <div className="form-section">
          <div className="kpi-mini four">
            <div><small className="muted">Monthly price</small><b>{price != null ? dollars(price) : "—"}</b></div>
            <div><small className="muted">Paid through</small><b>{day(data.paidThrough)}</b></div>
            <div><small className="muted">Status</small><b>{data.daysLeft == null ? "—" : leftText(data.daysLeft)}</b></div>
            <div><small className="muted">Waiting to confirm</small><b>{pending}</b></div>
          </div>
        </div>
      </div>

      <div className="two-col">
        <div className="panel">
          <div className="panel-head"><div><h2>1. Pay OnePMS</h2><span>Send the payment with any of these, then report it here.</span></div></div>
          {!data.howToPay.length ? <div className="empty-note">OnePMS hasn't added payment details yet. Contact OnePMS support.</div> : (
            <div className="pay-list">
              {data.howToPay.map((p: any) => (
                <div key={p.method} className="pay-item">
                  <div><small className="muted">{p.label}</small><b>{p.to}</b></div>
                  {p.method !== "cash" && p.method !== "other" && <button className="btn sm" onClick={() => navigator.clipboard?.writeText(p.to).then(() => toast("Copied"), () => toast("Copy it by hand", "error"))}><Copy size={14} /> Copy</button>}
                </div>
              ))}
              {price != null && <p className="hint" style={{ margin: "4px 0 0" }}>Put your hotel name in the payment note so it can be matched.</p>}
            </div>
          )}
        </div>
        <div className="panel">
          <div className="panel-head"><div><h2>2. Report your payment</h2><span>Renew for 1 to 12 months. It counts once OnePMS confirms it.</span></div></div>
          <div className="form-section">
            <div className="field" style={{ marginBottom: 14 }}>
              <label>Paid with</label>
              <div className="pay-methods" role="radiogroup" aria-label="Paid with">
                {methods.map((m) => (
                  <label key={m} className={`pay-method m-${m} ${v.method === m ? "on" : ""}`}>
                    <input type="radio" name="pay-method" value={m} checked={v.method === m} onChange={() => setF({ ...v, method: m })} />
                    <span className="pm-dot" aria-hidden="true">{PM_MARK[m] ?? "•"}</span>{METHOD[m]}
                  </label>
                ))}
              </div>
            </div>
            <div className="shr-grid">
              <Field label="Months"><select value={v.months} onChange={(e) => setMonths(Number(e.target.value))}>{Array.from({ length: 12 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{m} month{m === 1 ? "" : "s"}</option>)}</select></Field>
              <Field label="Amount paid (USD)"><input inputMode="decimal" value={v.amount} onChange={(e) => setF({ ...v, amount: e.target.value })} placeholder="0.00" /></Field>

              <Field label="Transaction ID (optional)"><input value={v.reference} maxLength={120} onChange={(e) => setF({ ...v, reference: e.target.value })} placeholder={v.method === "cash" ? "Receipt # or who you paid" : "From the app's receipt"} /></Field>
              <Field label="Note (optional)" wide><input value={v.note} maxLength={500} onChange={(e) => setF({ ...v, note: e.target.value })} /></Field>
            </div>
            <ShotPicker shot={shot} onChange={setShot} label={v.method === "cash" ? "Photo of the receipt (optional)" : "Screenshot of the payment (recommended)"} />
            {data.level !== "none" && <p className="hint">If confirmed, you're paid from {day(data.nextStart)} for {v.months} month{Number(v.months) === 1 ? "" : "s"}.</p>}
            <button className="btn primary" style={{ marginTop: 12 }} disabled={busy} onClick={submit}><Send size={16} /> {busy ? "Sending…" : "I've paid: send to OnePMS"}</button>
          </div>
        </div>
      </div>

      <div className="panel" style={{ marginTop: 18 }}>
        <div className="panel-head"><div><h2>Payment history</h2><span>You get an email when a payment is confirmed.</span></div></div>
        {!data.payments.length ? <div className="empty-note">No payments yet.</div> : (
          <SmartTable id="billing-1"><table className="data-table compact">
            <thead><tr><th>Date</th><th className="num">Amount</th><th>Paid with</th><th>Months</th><th>Covers</th><th>Status</th></tr></thead>
            <tbody>{data.payments.map((p: any) => (
              <tr key={p.id}>
                <td>{day(p.createdAt)}</td><td className="num">{dollars(p.amountCents)}</td>
                <td>{METHOD[p.method] ?? p.method}{p.reference && <small className="muted" style={{ display: "block" }}>{p.reference}</small>}{p.hasProof && <a className="muted" style={{ display: "block", fontSize: 12 }} href={`/api/billing/payments/${p.id}/proof`} target="_blank" rel="noreferrer">Screenshot</a>}</td>
                <td>{p.months}</td><td>{p.periodFrom ? `${day(p.periodFrom)} – ${day(p.periodTo)}` : "—"}</td>
                <td><span className={`pill ${PAY_STATUS[p.status]?.[1] ?? ""}`}>{PAY_STATUS[p.status]?.[0] ?? p.status}</span>{p.rejectReason && <small className="muted" style={{ display: "block" }}>{p.rejectReason}</small>}</td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </div>
    </>
  );
}
