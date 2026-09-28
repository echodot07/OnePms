import { useEffect, useRef, useState, type ReactNode } from "react";
import { Download, Mail, Printer } from "lucide-react";
import { api, dollars, longDate } from "../api";
import { Loading, PageHead, useDialog, useLoad, useMe, useToast } from "../ui";
import { AuditReports } from "./AuditReports";
import { SmartTable } from "../smartTable";

const TABS = [
  { id: "manager", label: "Manager's report", perm: "report.view" },
  { id: "audit", label: "Night audit reports", perm: "report.financial" },
  { id: "night-audit", label: "Emailed report", perm: "report.financial" },
  { id: "revenue", label: "Revenue by day", perm: "report.financial" },
  { id: "tax", label: "Tax", perm: "report.financial" },
  { id: "payments", label: "Payments", perm: "report.financial" },
  { id: "ledger", label: "Guest ledger & deposits", perm: "report.financial" },
];

const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const Csv = ({ href }: { href: string }) => <a className="btn" href={`/api${href}${href.includes("?") ? "&" : "?"}format=csv`} download><Download size={16} /> Download CSV</a>;

function Kpi({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return <div className="kpi"><div className="label">{label}</div><div className="value">{value}</div>{sub && <div className="delta neutral">{sub}</div>}</div>;
}

export function Reports({ tab }: { tab: string | undefined }) {
  const { me, can } = useMe();
  const tabs = TABS.filter((t) => can(t.perm));
  const active = tabs.find((t) => t.id === tab) ?? tabs[0];
  const [from, setFrom] = useState(me.businessDate.slice(0, 8) + "01");
  const [to, setTo] = useState(addDays(me.businessDate, -1) < from ? me.businessDate : addDays(me.businessDate, -1));
  if (!active) return <div className="panel"><div className="empty-note">You don't have access to reports.</div></div>;
  const needsRange = ["revenue", "tax", "payments"].includes(active.id);
  return (
    <>
      <PageHead eyebrow="Management" title="Reports" sub="Figures come from posted folio entries, so they always match the guests' bills." />
      <div className="subnav">{tabs.map((t) => <a key={t.id} href={`#/reports/${t.id}`} className={`subnav-link ${t.id === active.id ? "active" : ""}`}>{t.label}</a>)}</div>
      {needsRange && (
        <div className="filterbar">
          <div className="field sm"><label>From</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="field sm"><label>To</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <div className="action-row">
            <button className="btn sm" onClick={() => { setFrom(me.businessDate.slice(0, 8) + "01"); setTo(me.businessDate); }}>This month</button>
            <button className="btn sm" onClick={() => { const d = new Date(me.businessDate + "T00:00:00Z"); d.setUTCDate(0); const end = d.toISOString().slice(0, 10); setFrom(end.slice(0, 8) + "01"); setTo(end); }}>Last month</button>
          </div>
        </div>
      )}
      {active.id === "manager" && <Manager />}
      {active.id === "night-audit" && <NightAuditReport />}
      {active.id === "audit" && <AuditReports />}
      {active.id === "revenue" && <Revenue from={from} to={to} />}
      {active.id === "tax" && <Tax from={from} to={to} />}
      {active.id === "payments" && <PaymentsReport from={from} to={to} />}
      {active.id === "ledger" && <Ledger />}
    </>
  );
}

/** The report emailed after Close day (Jonas Managers Report + Department Audit), for any closed day. */
function NightAuditReport() {
  const { me, can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const last = addDays(me.businessDate, -1);
  const [date, setDate] = useState(last);
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let live = true;
    setHtml(null); setErr(null);
    fetch(`/api/reports/night-audit?date=${date}&format=html`, { credentials: "same-origin" })
      .then(async (r) => { const t = await r.text(); if (!live) return; if (r.ok) setHtml(t); else { try { setErr(JSON.parse(t).error); } catch { setErr(t); } } })
      .catch((e) => live && setErr(String(e)));
    return () => { live = false; };
  }, [date]);
  const fit = () => { const d = frame.current?.contentDocument; if (d && frame.current) frame.current.style.height = `${d.documentElement.scrollHeight + 8}px`; };
  const email = async () => {
    if (!(await dialog.confirm({ title: `Email the ${date} report now?`, message: "It goes to the addresses in Settings → Email.", ok: "Send email" }))) return;
    setBusy(true);
    try { const r = await api<any>("POST", `/night-audit/${date}/email`, {}); toast(`Report sent to ${r.to.join(", ")}`); }
    catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const base = `/api/reports/night-audit?date=${date}`;
  return (
    <>
      <div className="filterbar">
        <div className="field sm"><label>Business date</label><input type="date" value={date} max={last} onChange={(e) => e.target.value && setDate(e.target.value)} /></div>
        <button className="btn" disabled={!html} onClick={() => frame.current?.contentWindow?.print()}><Printer size={16} /> Print / PDF</button>
        <a className="btn" href={`${base}&format=csv-manager`} download><Download size={16} /> Managers CSV</a>
        <a className="btn" href={`${base}&format=csv-department`} download><Download size={16} /> Department CSV</a>
        {can("night_audit.run") && <button className="btn primary" disabled={busy || !html} onClick={email}><Mail size={16} /> Email it now</button>}
      </div>
      {err ? <div className="info-box">{err}</div> : !html ? <Loading error={null} /> : (
        <iframe ref={frame} title="Night audit report" srcDoc={html} onLoad={fit} className="report-frame" />
      )}
    </>
  );
}

function Manager() {
  const { me } = useMe();
  const [date, setDate] = useState(me.businessDate);
  const { data: r, error } = useLoad<any>(`/reports/manager?date=${date}`);
  return (
    <>
      <div className="filterbar">
        <div className="field sm"><label>Day</label><input type="date" value={date} max={me.businessDate} onChange={(e) => setDate(e.target.value)} /></div>
        <Csv href={`/reports/manager?date=${date}`} />
        <button className="btn" onClick={() => window.print()}><Printer size={16} /> Print</button>
      </div>
      {!r ? <Loading error={error} /> : <>
        {!r.dayClosed && <div className="info-box" style={{ marginBottom: 14 }}>⚠️ {longDate(r.date)} isn't closed yet. Room figures are what's <b>expected</b> tonight; they post at Close day.</div>}
        <div className="kpis report-kpis">
          <Kpi label="Occupancy" value={`${r.today.occupancyPercent}%`} sub={`${r.rooms.occupied} of ${r.rooms.available} rooms`} />
          <Kpi label="Room revenue" value={dollars(r.today.roomRevenueCents)} sub={`MTD ${dollars(r.monthToDate.roomRevenueCents)}`} />
          <Kpi label="ADR" value={dollars(r.today.adrCents)} sub={`MTD ${dollars(r.monthToDate.adrCents)}`} />
          <Kpi label="RevPAR" value={dollars(r.today.revparCents)} sub={`MTD ${dollars(r.monthToDate.revparCents)}`} />
          <Kpi label="Out of order" value={r.rooms.outOfOrder} sub={`${r.rooms.vacant} vacant`} />
          <Kpi label="Payments" value={dollars(r.paymentsTotalCents)} sub={`Guest ledger ${dollars(r.guestLedgerCents)}`} />
        </div>
        <div className="grid">
          <div className="panel">
            <div className="panel-head"><h2>Posted on {r.date}</h2><span>By charge code</span></div>
            <div className="table-wrap"><table className="data-table compact">
              <thead><tr><th>Code</th><th>Name</th><th style={{ textAlign: "right" }}>Amount</th></tr></thead>
              <tbody>
                {!r.postingsByCode.length && <tr><td colSpan={3} className="muted">Nothing posted.</td></tr>}
                {r.postingsByCode.map((c: any) => <tr key={c.code}><td>{c.code}</td><td>{c.name}</td><td style={{ textAlign: "right" }}>{dollars(c.cents)}</td></tr>)}
              </tbody>
            </table></div>
          </div>
          <div className="panel">
            <div className="panel-head"><h2>Payments</h2><span>Net of refunds</span></div>
            <div className="table-wrap"><table className="data-table compact">
              <tbody>
                {!r.payments.length && <tr><td className="muted">No payments.</td></tr>}
                {r.payments.map((p: any, i: number) => <tr key={i}><td>{p.method}{p.brand ? ` · ${p.brand}` : ""}</td><td>{p.count}</td><td style={{ textAlign: "right" }}>{dollars(p.cents)}</td></tr>)}
                <tr className="total-row"><td>Total</td><td></td><td style={{ textAlign: "right" }}>{dollars(r.paymentsTotalCents)}</td></tr>
              </tbody>
            </table></div>
            <div className="panel-body">
              <div className="stats-row">
                <div className="mini"><b>{r.movement.arrivals}</b><span>Arrivals</span></div>
                <div className="mini"><b>{r.movement.departures}</b><span>Departures</span></div>
                <div className="mini"><b>{r.movement.noShows}</b><span>No-shows</span></div>
              </div>
              <p className="hint">{r.movement.cancellations} cancelled · {r.movement.bookingsMade} booked · deposits held {dollars(r.depositsHeldCents)}{r.depositsOnHoldCents ? ` (${dollars(r.depositsOnHoldCents)} as card holds)` : ""}</p>
            </div>
          </div>
        </div>
      </>}
    </>
  );
}

function Revenue({ from, to }: { from: string; to: string }) {
  const { data: r, error } = useLoad<any>(`/reports/revenue?from=${from}&to=${to}`);
  if (!r) return <Loading error={error} />;
  return (
    <div className="panel">
      <div className="panel-head"><h2>{from} → {to}</h2><Csv href={`/reports/revenue?from=${from}&to=${to}`} /></div>
      <SmartTable id="reports-1"><table className="data-table compact">
        <thead><tr><th>Date</th><th>Sold</th><th>Occupancy</th><th style={{ textAlign: "right" }}>Room revenue</th><th style={{ textAlign: "right" }}>ADR</th><th style={{ textAlign: "right" }}>RevPAR</th><th style={{ textAlign: "right" }}>Tax</th><th style={{ textAlign: "right" }}>Fees</th><th style={{ textAlign: "right" }}>Payments</th></tr></thead>
        <tbody>
          {[...r.rows, { date: "Total", ...r.totals }].map((x: any) => (
            <tr key={x.date} className={x.date === "Total" ? "total-row" : ""}>
              <td>{x.date}</td><td>{x.roomsSold} / {x.roomsAvailable}</td><td>{x.occupancyPercent}%</td>
              <td style={{ textAlign: "right" }}>{dollars(x.roomRevenueCents)}</td><td style={{ textAlign: "right" }}>{dollars(x.adrCents)}</td>
              <td style={{ textAlign: "right" }}>{dollars(x.revparCents)}</td><td style={{ textAlign: "right" }}>{dollars(x.taxCents)}</td>
              <td style={{ textAlign: "right" }}>{dollars(x.feeCents)}</td><td style={{ textAlign: "right" }}>{dollars(x.paymentsCents)}</td>
            </tr>
          ))}
        </tbody>
      </table></SmartTable>
    </div>
  );
}

function Tax({ from, to }: { from: string; to: string }) {
  const { data: r, error } = useLoad<any>(`/reports/tax?from=${from}&to=${to}`);
  if (!r) return <Loading error={error} />;
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Tax collected {from} → {to}</h2><span>For filing. Long-stay nights (31+) show as exempt.</span></div><Csv href={`/reports/tax?from=${from}&to=${to}`} /></div>
      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>Code</th><th>Tax</th><th style={{ textAlign: "right" }}>Taxable room revenue</th><th style={{ textAlign: "right" }}>Tax collected</th><th style={{ textAlign: "right" }}>Exempt revenue</th><th style={{ textAlign: "right" }}>Exempt nights</th></tr></thead>
        <tbody>
          {!r.rows.length && <tr><td colSpan={6} className="muted">No tax posted in this period.</td></tr>}
          {r.rows.map((x: any) => (
            <tr key={x.code}><td><b>{x.code}</b></td><td>{x.name}</td><td style={{ textAlign: "right" }}>{dollars(x.taxableCents)}</td><td style={{ textAlign: "right" }}>{dollars(x.taxCents)}</td>
              <td style={{ textAlign: "right" }}>{dollars(x.exemptRevenueCents)}</td><td style={{ textAlign: "right" }}>{x.exemptNights}</td></tr>
          ))}
          <tr className="total-row"><td colSpan={3}>Total tax</td><td style={{ textAlign: "right" }}>{dollars(r.totalTaxCents)}</td><td colSpan={2}></td></tr>
        </tbody>
      </table></div>
    </div>
  );
}

function PaymentsReport({ from, to }: { from: string; to: string }) {
  const { data: r, error } = useLoad<any>(`/reports/payments?from=${from}&to=${to}`);
  if (!r) return <Loading error={error} />;
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Payments {from} → {to}</h2><span>{r.summary.map((x: any) => `${x.method} ${dollars(x.cents)}`).join(" · ") || "None"} · total {dollars(r.totalCents)}</span></div><Csv href={`/reports/payments?from=${from}&to=${to}`} /></div>
      <SmartTable id="reports-2"><table className="data-table compact">
        <thead><tr><th>Date</th><th>Guest</th><th>Type</th><th>For</th><th>Method</th><th style={{ textAlign: "right" }}>Net</th><th>Status</th><th>Clerk</th></tr></thead>
        <tbody>{r.rows.map((x: any, i: number) => (
          <tr key={i} className={x.status !== "approved" ? "row-muted" : ""}><td>{x.date}</td><td>{x.guest}</td><td>{x.type}</td><td>{x.purpose}</td><td>{x.card || x.method}</td>
            <td style={{ textAlign: "right" }}>{dollars(x.signedCents)}</td><td>{x.status}</td><td><small className="muted">{x.clerk}</small></td></tr>
        ))}</tbody>
      </table></SmartTable>
    </div>
  );
}

function Ledger() {
  const { data: r, error } = useLoad<any>("/reports/ledger");
  if (!r) return <Loading error={error} />;
  return (
    <div className="grid">
      <div className="panel">
        <div className="panel-head"><div><h2>Open balances · {dollars(r.totalBalanceCents)}</h2><span>In-house guests and anyone who still owes or is owed</span></div><Csv href="/reports/ledger" /></div>
        <SmartTable id="reports-3"><table className="data-table compact">
          <thead><tr><th>Room</th><th>Guest</th><th>Status</th><th>Departs</th><th style={{ textAlign: "right" }}>Balance</th></tr></thead>
          <tbody>{r.folios.map((f: any) => (
            <tr key={f.folio} className="clickable" onClick={() => { window.location.hash = `#/reservations/${f.reservationId}`; }}>
              <td>{f.room ?? "—"}</td><td>{f.guest}</td><td>{f.status.replace("_", " ")}</td><td>{f.departure}</td>
              <td style={{ textAlign: "right" }} className={f.balanceCents > 0 ? "text-due" : ""}>{dollars(f.balanceCents)}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      </div>
      <div className="panel">
        <div className="panel-head"><h2>Deposits held · {dollars(r.totalDepositsCents)}</h2></div>
        <div className="table-wrap"><table className="data-table compact">
          <tbody>
            {!r.deposits.length && <tr><td className="muted">No deposits held.</td></tr>}
            {r.deposits.map((d: any) => (
              <tr key={d.reservationId} className="clickable" onClick={() => { window.location.hash = `#/reservations/${d.reservationId}`; }}>
                <td>{d.guest}<small className="muted" style={{ display: "block" }}>{d.how}</small></td><td>{d.status.replace("_", " ")}</td><td style={{ textAlign: "right" }}>{dollars(d.heldCents)}</td></tr>
            ))}
          </tbody>
        </table></div>
      </div>
    </div>
  );
}
