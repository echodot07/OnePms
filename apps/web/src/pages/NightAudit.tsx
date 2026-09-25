import { useState } from "react";
import { api, longDate } from "../api";
import { Loading, PageHead, useLoad, useMe, useToast } from "../ui";

export function NightAudit() {
  const { data, error, reload } = useLoad<any>("/night-audit");
  const { reload: reloadMe } = useMe();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading error={error} />;
  const ready = data.checks.every((c: any) => c.ok);

  const close = async () => {
    if (!window.confirm(`Close ${data.businessDate} and move to the next business date? This can't be undone.`)) return;
    setBusy(true);
    try {
      const r = await api<{ businessDate: string }>("POST", "/night-audit/close-day", {});
      toast(`Day closed. Business date is now ${r.businessDate}.`);
      reload();
      reloadMe();
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead eyebrow="Operations" title="Night Audit" sub={`Business date ${longDate(data.businessDate)}`}
        actions={<button className="btn primary" disabled={!ready || busy} onClick={close}>☾ Close day</button>} />
      <div className="info-box" style={{ marginBottom: 18 }}>
        ⚠️ <b>Step one only.</b> This checks arrivals and departures and moves the business date forward.
        Posting room and tax charges, shift and card checks, and the automatic nightly run come with Folios.
      </div>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><h2>Before closing</h2><span>{ready ? "All clear" : "Fix these first"}</span></div>
        <div className="panel-body audit-steps">
          {data.checks.map((c: any) => (
            <div key={c.key} className="audit-step">
              <div className={`step-ico ${c.ok ? "ok" : "bad"}`}>{c.ok ? "✓" : "!"}</div>
              <div>
                <b>{c.label}</b>
                {!c.ok && (
                  <div className="step-items">
                    {c.items.map((i: any) => <a key={i.id} href={`#/reservations/${i.id}`}>{i.guestName} · {i.confirmationNumber}</a>)}
                  </div>
                )}
              </div>
              <span className={`pill ${c.ok ? "green" : "red"}`}>{c.ok ? "OK" : `${c.items.length} open`}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="panel">
        <div className="panel-head"><h2>Closed days</h2></div>
        {!data.history.length ? <div className="empty-note">No days closed yet.</div> : (
          <div className="table-wrap"><table className="data-table">
            <thead><tr><th>Business date</th><th>Closed at</th><th>In house</th></tr></thead>
            <tbody>{data.history.map((h: any) => (
              <tr key={h.id}><td><b>{h.businessDate}</b></td><td>{new Date(h.completedAt).toLocaleString()}</td><td>{h.summary?.inHouse ?? "—"}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
