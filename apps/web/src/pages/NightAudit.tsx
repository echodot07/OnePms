import { Moon } from "lucide-react";
import { useState } from "react";
import { api, dollars, longDate } from "../api";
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
        actions={<button className="btn primary" disabled={!ready || busy} onClick={close}><Moon size={16} /> Close day</button>} />
      <div className="info-box" style={{ marginBottom: 18 }}>
        Close day posts room and tax for the <b>{data.inHouse}</b> in-house guest{data.inHouse === 1 ? "" : "s"}, writes the accounting journal,
        batches today's card payments (simulated), then moves to the next business date. Running it twice can't double-charge anyone.
        <br /><small className="muted">It still runs when you press the button. The automatic nightly run comes later.</small>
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
                    {c.items.map((i: any) => c.link === "reservation"
                      ? <a key={i.id} href={`#/reservations/${i.id}`}>{i.label}</a>
                      : <a key={i.id} href="#/folios">{i.label}</a>)}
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
            <thead><tr><th>Business date</th><th>Closed at</th><th>Occupied</th><th>Occupancy</th><th style={{ textAlign: "right" }}>Room revenue</th><th style={{ textAlign: "right" }}>ADR</th><th style={{ textAlign: "right" }}>Tax</th><th style={{ textAlign: "right" }}>Payments</th></tr></thead>
            <tbody>{data.history.map((h: any) => {
              const x = h.summary ?? {};
              return (
                <tr key={h.id}><td><b>{h.businessDate}</b></td><td>{new Date(h.completedAt).toLocaleString()}</td>
                  <td>{x.occupiedRooms ?? x.inHouse ?? "—"}{x.totalRooms ? ` / ${x.totalRooms}` : ""}</td><td>{x.occupancyPercent != null ? `${x.occupancyPercent}%` : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.roomRevenueCents != null ? dollars(x.roomRevenueCents) : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.adrCents != null ? dollars(x.adrCents) : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.taxCents != null ? dollars(x.taxCents) : "—"}</td>
                  <td style={{ textAlign: "right" }}>{x.paymentsCents != null ? dollars(x.paymentsCents) : "—"}</td></tr>
              );
            })}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
