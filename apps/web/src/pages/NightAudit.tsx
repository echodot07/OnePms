import { Mail, Moon } from "lucide-react";
import { useState } from "react";
import { api, dollars, longDate } from "../api";
import { Loading, PageHead, useDialog, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

export function NightAudit() {
  const { data, error, reload } = useLoad<any>("/night-audit");
  const { reload: reloadMe } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  if (!data) return <Loading error={error} />;
  const EMAIL: Record<string, [string, string]> = { sent: ["Sent", "green"], failed: ["Failed", "red"], not_configured: ["Not set up", "orange"], pending: ["Sending", "blue"], sending: ["Sending", "blue"] };
  const sendReport = async (date: string) => {
    setSending(date);
    try { const r = await api<any>("POST", `/night-audit/${date}/email`, {}); toast(`Report for ${date} sent to ${r.to.join(", ")}`); }
    catch (e: any) { toast(e.message, "error"); } finally { setSending(null); reload(); }
  };
  const ready = data.checks.every((c: any) => c.ok);
  const open = data.checks.filter((c: any) => !c.ok);

  const close = async () => {
    const message = (
      <>
        <p>Room and tax are posted and the business date moves to the next day. This can't be undone.</p>
        {open.length > 0 && <><p><b>Close day will also:</b></p><ul className="plain-list">{open.map((c: any) => <li key={c.key}>{c.items.length} × {c.then}</li>)}</ul></>}
      </>
    );
    if (!(await dialog.confirm({ title: `Close ${data.businessDate}?`, message, ok: "Close day" }))) return;
    setBusy(true);
    try {
      const r = await api<{ businessDate: string; reportEmail: string; summary: any }>("POST", "/night-audit/close-day", {});
      const x = r.summary ?? {};
      const extra = [x.autoNoShows ? `${x.autoNoShows} no-show${x.autoNoShows === 1 ? "" : "s"}` : "", x.autoExtended ? `${x.autoExtended} kept one more night` : "", x.drawersAutoClosed ? `${x.drawersAutoClosed} drawer${x.drawersAutoClosed === 1 ? "" : "s"} closed (count ${x.drawersAutoClosed === 1 ? "it" : "them"})` : ""].filter(Boolean).join(" · ");
      toast(`Day closed. Business date is now ${r.businessDate}.${extra ? ` ${extra}.` : ""}${r.reportEmail === "sending" ? " The report is being emailed." : ""}`);
      setTimeout(reload, 4000);
      reload();
      reloadMe();
      window.dispatchEvent(new Event("onepms:drawer-check"));
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead eyebrow="Operations" title="Night Audit" sub={`Business date ${longDate(data.businessDate)}`}
        actions={<button className="btn primary" disabled={busy} onClick={close}><Moon size={16} /> Close day</button>} />
      <div className="info-box" style={{ marginBottom: 18 }}>
        Close day posts room and tax for the <b>{data.inHouse}</b> in-house guest{data.inHouse === 1 ? "" : "s"}, writes the accounting journal,
        batches today's card payments (simulated), then moves to the next business date. Running it twice can't double-charge anyone.
        <br /><small className="muted">
          {data.reportEmail.enabled
            ? <>The night audit report is emailed to <b>{data.reportEmail.to.join(", ")}</b> after Close day. </>
            : <>The night audit report isn't emailed yet. <a href="#/settings/email">Set it up in Settings → Email</a>. </>}
          <a href="#/reports/night-audit">View reports of closed days</a>.
        </small>
      </div>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><h2>Before closing</h2><span>{ready ? "All clear" : "Close day handles these, or fix them first"}</span></div>
        <div className="panel-body audit-steps">
          {data.checks.map((c: any) => (
            <div key={c.key} className="audit-step">
              <div className={`step-ico ${c.ok ? "ok" : "warn"}`}>{c.ok ? "✓" : "!"}</div>
              <div>
                <b>{c.label}</b>
                {!c.ok && c.then && <small className="step-then">{c.then}</small>}
                {!c.ok && (
                  <div className="step-items">
                    {c.items.map((i: any) => c.link === "reservation"
                      ? <a key={i.id} href={`#/reservations/${i.id}`}>{i.label}</a>
                      : c.key === "drawers" ? <DrawerClose key={i.id} id={i.id} label={i.label} onClosed={reload} />
                      : <a key={i.id} href="#/folios">{i.label}</a>)}
                  </div>
                )}
              </div>
              <span className={`pill ${c.ok ? "green" : "orange"}`}>{c.ok ? "OK" : `${c.items.length} open`}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="panel">
        <div className="panel-head"><h2>Closed days</h2></div>
        {!data.history.length ? <div className="empty-note">No days closed yet.</div> : (
          <SmartTable id="nightaudit-1"><table className="data-table">
            <thead><tr><th>Business date</th><th>Closed at</th><th>Occupied</th><th>Occupancy</th><th style={{ textAlign: "right" }}>Room revenue</th><th style={{ textAlign: "right" }}>ADR</th><th style={{ textAlign: "right" }}>Tax</th><th style={{ textAlign: "right" }}>Payments</th><th>Report email</th></tr></thead>
            <tbody>{data.history.map((h: any) => {
              const x = h.summary ?? {};
              return (
                <tr key={h.id}><td><b>{h.businessDate}</b></td><td>{new Date(h.completedAt).toLocaleString()}</td>
                  <td>{x.occupiedRooms ?? x.inHouse ?? "—"}{x.totalRooms ? ` / ${x.totalRooms}` : ""}</td><td>{x.occupancyPercent != null ? `${x.occupancyPercent}%` : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.roomRevenueCents != null ? dollars(x.roomRevenueCents) : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.adrCents != null ? dollars(x.adrCents) : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.taxCents != null ? dollars(x.taxCents) : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.paymentsCents != null ? dollars(x.paymentsCents) : "—"}</td>
                  <td>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {h.email ? <span className={`pill ${EMAIL[h.email.status]?.[1] ?? ""}`} title={h.email.error ?? (h.email.sentAt ? `Sent ${new Date(h.email.sentAt).toLocaleString()} to ${h.email.to.join(", ")}` : "")}>{EMAIL[h.email.status]?.[0] ?? h.email.status}</span> : <span className="muted">—</span>}
                      {h.status === "completed" && <button className="btn sm" disabled={sending === h.businessDate} onClick={() => sendReport(h.businessDate)} title="Email this day's report now"><Mail size={14} /> {h.email?.status === "sent" ? "Resend" : "Send"}</button>}
                    </div>
                  </td></tr>
              );
            })}</tbody>
          </table></SmartTable>
        )}
      </div>
    </>
  );
}

/** An open cash drawer blocking Close day: count it and close it right here. */
function DrawerClose({ id, label, onClosed }: { id: string; label: string; onClosed: () => void }) {
  const [open, setOpen] = useState(false);
  const d = useLoad<any>(open ? `/cash-shifts/${id}` : null, [open]);
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (!open) return <div className="drawer-row"><span>{label}</span><button className="btn sm" onClick={() => setOpen(true)}>Count and close drawer</button></div>;
  const diff = d.data && counted !== "" ? Math.round(Number(counted) * 100) - d.data.expectedCents : null;
  const save = async () => {
    setBusy(true);
    try { await api("POST", `/cash-shifts/${id}/close`, { countedCashCents: Math.round(Number(counted) * 100), ...(note.trim() ? { note: note.trim() } : {}) }); toast("Drawer closed"); onClosed(); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  return (
    <div className="drawer-close">
      <b>{label}</b>
      {!d.data ? <Loading error={d.error} /> : (
        <>
          <span className="muted">Opened {new Date(d.data.openedAt).toLocaleString()} · cash expected in the drawer <b>{dollars(d.data.expectedCents)}</b></span>
          <div className="drawer-close-row">
            <label className="field"><span>Counted cash (USD)</span><input type="number" min="0" step="0.01" value={counted} onChange={(e) => setCounted(e.target.value)} autoFocus /></label>
            <label className="field grow"><span>Note {diff ? "(required: explain the difference)" : "(optional)"}</span><input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
          </div>
          {diff != null && <span className={diff === 0 ? "amt-credit" : "amt-owed"}>{diff === 0 ? "✓ Matches" : `${diff > 0 ? "Over" : "Short"} by ${dollars(Math.abs(diff))}`}</span>}
          <div className="action-row">
            <button className="btn primary" disabled={busy || counted === ""} onClick={save}>Close drawer</button>
            <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </>
      )}
    </div>
  );
}
