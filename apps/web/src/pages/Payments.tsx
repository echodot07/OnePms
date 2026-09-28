import { useEffect, useState } from "react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

export function Payments() {
  const { me, can } = useMe();
  const [date, setDate] = useState(me.businessDate);
  const list = useLoad<{ date: string; rows: any[] }>(`/payments?date=${date}`);
  return (
    <>
      <PageHead eyebrow="Front desk" title="Folios & Payments" sub="Your cash drawer and every payment taken. Open a reservation to see its folio." />
      {can("cash.shift") && <CashDrawer onChanged={list.reload} />}
      <div className="panel">
        <div className="panel-head">
          <h2>Payments</h2>
          <input type="date" className="search-sm" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        {!list.data ? <Loading error={list.error} /> : !list.data.rows.length ? <div className="empty-note">No payments on {date}.</div> : (
          <SmartTable id="payments-1"><table className="data-table compact">
            <thead><tr><th>Time</th><th>Guest</th><th>Type</th><th>For</th><th>Method</th><th style={{ textAlign: "right" }}>Amount</th><th>Status</th><th>By</th></tr></thead>
            <tbody>{list.data.rows.map((p) => (
              <tr key={p.id} className={p.reservationId ? "clickable" : ""} onClick={() => p.reservationId && (window.location.hash = `#/reservations/${p.reservationId}`)}>
                <td>{new Date(p.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</td>
                <td>{p.guest ?? <span className="muted">deposit</span>}</td>
                <td>{p.type}</td><td>{p.purpose}</td>
                <td>{p.method === "card" ? `${p.cardBrand} ••${p.cardLast4}` : p.method}</td>
                <td style={{ textAlign: "right" }}>{p.type === "refund" || p.type === "void" ? `−${dollars(p.amountCents)}` : dollars(p.amountCents)}</td>
                <td><span className={`pill ${p.status === "approved" ? "green" : p.status === "declined" ? "red" : "orange"}`}>{p.status}</span></td>
                <td><small className="muted">{p.by}</small></td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </div>
    </>
  );
}

function CashDrawer({ onChanged }: { onChanged: () => void }) {
  const { data, error, reload } = useLoad<any>("/cash-shift");
  const toast = useToast();
  const [drawer, setDrawer] = useState("Front Desk 1");
  const [float, setFloat] = useState("100.00");
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const h = () => { reload(); onChanged(); };
    window.addEventListener("onepms:drawer-opened", h);
    return () => window.removeEventListener("onepms:drawer-opened", h);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return <Loading error={error} />;

  const run = async (path: string, body: object, msg: string) => {
    setBusy(true);
    try { await api("POST", path, body); toast(msg); setCounted(""); setNote(""); reload(); onChanged(); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };

  const s = data.shift, t = data.totals;
  const variance = s && counted !== "" ? Math.round(Number(counted) * 100) - t.expectedCents : null;
  return (
    <div className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-head"><div><h2>My cash drawer</h2><span>{s ? `${s.drawerName} · opened ${new Date(s.openedAt).toLocaleString()}` : "Closed"}</span></div>
        <span className={`pill ${s ? "green" : ""}`}>{s ? "Open" : "Closed"}</span></div>
      <div className="panel-body">
        {!s ? (
          <form className="form-grid cols-4" onSubmit={(e) => { e.preventDefault(); run("/cash-shift/open", { drawerName: drawer, openingFloatCents: Math.round(Number(float) * 100) }, "Drawer opened"); }}>
            <Field label="Drawer"><input value={drawer} onChange={(e) => setDrawer(e.target.value)} required /></Field>
            <Field label="Starting cash (USD)"><input type="number" min="0" step="0.01" value={float} onChange={(e) => setFloat(e.target.value)} required /></Field>
            <div style={{ alignSelf: "end" }}><button className="btn primary" disabled={busy}>Open drawer</button></div>
          </form>
        ) : (
          <>
            <div className="folio-totals" style={{ padding: 0, marginBottom: 14 }}>
              <div><span>Starting cash</span><b>{dollars(s.openingFloatCents)}</b></div>
              <div><span>Cash taken</span><b>{dollars(t.inCents)}</b></div>
              <div><span>Cash paid out</span><b>{dollars(t.outCents)}</b></div>
              <div><span>Should be in drawer</span><b>{dollars(t.expectedCents)}</b></div>
            </div>
            <form className="form-grid cols-4" onSubmit={(e) => { e.preventDefault(); run("/cash-shift/close", { countedCashCents: Math.round(Number(counted) * 100), note: note || undefined }, "Drawer closed"); }}>
              <Field label="Counted cash (USD)" hint={variance == null ? undefined : variance === 0 ? "Balanced ✓" : `${variance > 0 ? "Over" : "Short"} by ${dollars(Math.abs(variance))}`}>
                <input type="number" min="0" step="0.01" value={counted} onChange={(e) => setCounted(e.target.value)} required />
              </Field>
              {variance !== null && variance !== 0 && <Field label="Why is it different?" wide><input value={note} onChange={(e) => setNote(e.target.value)} required /></Field>}
              <div style={{ alignSelf: "end" }}><button className="btn primary" disabled={busy}>Close drawer</button></div>
            </form>
          </>
        )}
      </div>
      {data.recent.some((r: any) => r.closedAt) && (
        <SmartTable id="payments-2"><table className="data-table compact">
          <thead><tr><th>Drawer</th><th>Clerk</th><th>Opened</th><th>Closed</th><th style={{ textAlign: "right" }}>Expected</th><th style={{ textAlign: "right" }}>Counted</th><th style={{ textAlign: "right" }}>Difference</th></tr></thead>
          <tbody>{data.recent.filter((r: any) => r.closedAt).slice(0, 8).map((r: any) => (
            <tr key={r.id}><td>{r.drawerName}</td><td>{r.userName}</td><td>{new Date(r.openedAt).toLocaleString()}</td><td>{new Date(r.closedAt).toLocaleString()}</td>
              <td style={{ textAlign: "right" }}>{dollars(r.expectedCashCents)}</td><td style={{ textAlign: "right" }}>{dollars(r.countedCashCents)}</td>
              <td style={{ textAlign: "right" }} className={r.varianceCents ? "text-due" : ""}>{dollars(r.varianceCents)}{r.varianceNote && <small className="muted"> {r.varianceNote}</small>}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </div>
  );
}
