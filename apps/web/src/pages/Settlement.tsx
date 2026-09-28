/**
 * Settlement & batch center: card money from OnePMS, grouped into batches
 * and checked against Shift4 and the bank. Differences are shown and
 * recorded, never "fixed" by changing payments.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Download, ExternalLink, FileText, Lock, LockOpen, RefreshCw } from "lucide-react";
import { api, dollars } from "../api";
import { Loading, PageHead, Sheet, useDialog, useLoad, useMe, useToast } from "../ui";
import { TestBadge } from "./FrontDesk";
import { SmartTable } from "../smartTable";

const TABS = [
  { id: "dashboard", label: "Dashboard" },
  { id: "transactions", label: "Transactions" },
  { id: "batches", label: "Batches" },
  { id: "reconciliation", label: "Reconciliation" },
  { id: "settings", label: "Settings & reports" },
];

/**
 * Settlement opens only after the password is typed again (Settlement settings).
 * The lock is checked every minute and when the window comes back, so an idle
 * screen locks itself.
 */
export function Settlement({ tab }: { tab: string | undefined }) {
  const lock = useLoad<{ required: boolean; unlocked: boolean; minutes: number }>("/settlement/lock");
  const { reload } = lock;
  useEffect(() => {
    const t = window.setInterval(reload, 60_000);
    window.addEventListener("focus", reload);
    return () => { window.clearInterval(t); window.removeEventListener("focus", reload); };
  }, [reload]);
  if (!lock.data) return <Loading error={lock.error} />;
  if (lock.data.required && !lock.data.unlocked) return <SettlementLock minutes={lock.data.minutes} onUnlocked={reload} />;
  return <SettlementPages tab={tab} locking={lock.data.required} onLocked={reload} />;
}

function SettlementLock({ minutes, onUnlocked }: { minutes: number; onUnlocked: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await api("POST", "/settlement/unlock", { password }); setPassword(""); onUnlocked(); }
    catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };
  return (
    <>
      <PageHead eyebrow="Card settlement" title="Settlement is locked" />
      <form className="panel lock-panel" onSubmit={submit}>
        <div className="lock-icon"><Lock size={28} /></div>
        <h2>Enter your password to open Settlement</h2>
        <p className="muted">Card batches and totals are protected. It locks again after {minutes} minute{minutes === 1 ? "" : "s"} without use.</p>
        <div className="field"><label htmlFor="settle-pw">Your password</label>
          <input id="settle-pw" type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} /></div>
        {error && <div className="form-error">{error}</div>}
        <button className="btn primary" disabled={busy || !password}><LockOpen size={16} /> {busy ? "Checking…" : "Open Settlement"}</button>
      </form>
    </>
  );
}

function SettlementPages({ tab, locking, onLocked }: { tab: string | undefined; locking: boolean; onLocked: () => void }) {
  const active = TABS.find((t) => t.id === (tab ?? "").split("?")[0]) ?? TABS[0]!;
  const summary = useLoad<any>("/settlement/summary");
  const sim = summary.data?.capabilities.mode === "simulate";
  return (
    <>
      <PageHead eyebrow="Card settlement" title={active.label}
        sub={summary.data ? `Business date ${summary.data.businessDate}` : undefined}
        actions={<>{sim && <TestBadge title="Shift4 is not connected. Batches are closed by the OnePMS simulator; no money moves.">Test mode · Shift4 not connected</TestBadge>}
          {summary.data?.portalUrl && <a className="btn" href={summary.data.portalUrl} target="_blank" rel="noreferrer"><ExternalLink size={16} /> Processor portal</a>}
          {locking && <button className="btn" onClick={() => api("POST", "/settlement/lock").then(onLocked)}><Lock size={16} /> Lock</button>}</>} />
      <div className="subnav">{TABS.map((t) => <a key={t.id} href={`#/settlement/${t.id}`} className={`subnav-link ${t.id === active.id ? "active" : ""}`}>{t.label}</a>)}</div>
      {active.id === "dashboard" && <Dashboard summary={summary} />}
      {active.id === "transactions" && <Transactions />}
      {active.id === "batches" && <Batches />}
      {active.id === "reconciliation" && <Reconciliation />}
      {active.id === "settings" && <SettingsTab />}
    </>
  );
}

const qs = (o: Record<string, string | number | undefined | null>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== "" && v != null).map(([k, v]) => [k, String(v)])).toString();

function Exports({ path, query }: { path: string; query: string }) {
  const sep = query ? "&" : "";
  return (
    <div className="action-row">
      <a className="btn sm" href={`/api${path}?${query}${sep}format=csv`}><Download size={14} /> CSV</a>
      <a className="btn sm" href={`/api${path}?${query}${sep}format=pdf`}><FileText size={14} /> PDF</a>
    </div>
  );
}

// ================================================================ Dashboard
function Dashboard({ summary }: { summary: ReturnType<typeof useLoad<any>> }) {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const s = summary.data;
  if (!s) return <Loading error={summary.error} />;
  const last = s.lastBatch;
  const close = async () => {
    if (!(await dialog.confirm({ title: "Close the batch now?", message: `${s.openBatch.count} card transaction(s), net ${dollars(s.openBatch.net)}. ${s.capabilities.note}`, ok: "Close batch" }))) return;
    setBusy(true);
    try { const b = await api<any>("POST", "/settlement/batches/close", {}); toast(`Batch #${b.pmsBatchNumber} closed · ${dollars(b.expectedTotalCents)}`); summary.reload(); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  return (
    <>
      <div className="kpis">
        <Tile label="Waiting to batch" value={dollars(s.openBatch.net)} sub={`${s.openBatch.count} transactions · sales ${dollars(s.openBatch.gross)} · refunds ${dollars(s.openBatch.refunds)} · voids ${dollars(s.openBatch.voids)}`} />
        <Tile label="Last settlement" value={last ? `#${last.pmsBatchNumber}` : "None yet"} sub={last ? `${last.businessDate} · ${dollars(last.expectedTotalCents)} · ${last.status}${last.mode === "simulate" ? " (test)" : ""}` : ""} href={last ? `#/settlement/batches?open=${last.id}` : undefined} />
        <Tile label="Unsettled batches" value={String(s.unsettledBatches)} href="#/settlement/batches" />
        <Tile label="Open card holds" value={dollars(s.openAuthorizations.cents)} sub={`${s.openAuthorizations.count} authorization(s)`} href="#/settlement/transactions?view=open_auth" />
        <Tile label="Declines today" value={String(s.declinesToday)} />
      </div>
      <div className="grid">
        <div className="panel">
          <div className="panel-head"><div><h2>Batch</h2><span>{s.capabilities.note}</span></div></div>
          <div className="panel-body">
            {s.capabilities.closeBatch ? (
              <button className="btn primary" disabled={busy || !can("settlement.batch") || !s.openBatch.count} onClick={close} title={!can("settlement.batch") ? "Needs permission to close batches" : ""}>Close batch now</button>
            ) : (
              <div className="info-box warn-box">Closing a batch from OnePMS isn't available with the current Shift4 connection. {s.portalUrl ? <a href={s.portalUrl} target="_blank" rel="noreferrer">Close it in the processor portal</a> : "Close it in Shift4's portal"}, then record the totals under Batches → Reconcile.</div>
            )}
            <p className="hint">{s.settings.closeBatchAtNightAudit ? "Batches also close automatically when the day is closed." : "Batches are closed by hand only."}</p>
          </div>
        </div>
        <div className="panel">
          <div className="panel-head"><div><h2>Exceptions</h2><span>Things to look at before and after settlement</span></div></div>
          <div className="panel-body">
            {!s.exceptions.length ? <p className="muted">Nothing needs attention.</p> : s.exceptions.map((x: any, i: number) => (
              <div key={i} className={x.severity === "stop" ? "form-error" : "info-box warn-box"}>{x.message}</div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function Tile({ label, value, sub, href }: { label: string; value: string; sub?: string; href?: string | undefined }) {
  const body = <><div className="label">{label}</div><div className="value">{value}</div>{sub && <small className="muted">{sub}</small>}</>;
  return href ? <a className="kpi clickable" href={href} style={{ textDecoration: "none", color: "inherit" }}>{body}</a> : <div className="kpi">{body}</div>;
}

// ================================================================ Transactions
const VIEWS: [string, string][] = [["all", "All"], ["unsettled", "Unsettled"], ["captures", "Card captures"], ["voids", "Voided"], ["refunds", "Refunds"], ["open_auth", "Open authorizations"], ["releases", "Authorization releases"]];
const EMPTY_FILTERS = { from: "", to: "", bdFrom: "", bdTo: "", batchStatus: "", pmsBatch: "", processorBatch: "", txnId: "", authCode: "", guest: "", room: "", folio: "", last4: "", terminal: "", employee: "", amountMin: "", amountMax: "", type: "", status: "" };

function Transactions() {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [view, setView] = useState(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("view") ?? "all");
  const [draft, setDraft] = useState<Record<string, string>>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<Record<string, string>>(EMPTY_FILTERS);
  const [more, setMore] = useState(false);
  const query = qs({ view, ...applied });
  const rows = useLoad<any[]>(`/settlement/transactions?${query}`);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setDraft({ ...draft, [k]: e.target.value });
  const key = () => `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const act = async (r: any, what: "void" | "refund" | "release" | "capture") => {
    try {
      if (what === "capture") {
        const amt = await dialog.ask({ title: `Capture ${r.card}`, message: `Up to ${dollars(r.openAmount)} is held for ${r.guest ?? "this guest"}. It posts as a card payment on folio ${r.folio}.`, ok: "Capture", input: { label: "Amount ($)", placeholder: (r.openAmount / 100).toFixed(2) } });
        if (!amt) return;
        await api("POST", `/folios/${r.folioId}/payments`, { method: "card", cardBrand: r.cardBrand, cardLast4: r.cardLast4, useAuthorizationId: r.id, amountCents: Math.round(Number(amt) * 100), idempotencyKey: key() });
        toast("Captured");
      } else {
        const title = what === "release" ? `Release the ${dollars(r.openAmount)} hold on ${r.card}?` : what === "void" ? `Void ${dollars(r.amount)} on ${r.card}?` : `Refund ${r.card}`;
        const reason = await dialog.ask({ title, message: what === "refund" ? `Up to ${dollars(r.amount)}. The refund goes back to the same card and posts on the folio.` : "This is recorded in the change history with your name.", ok: what === "refund" ? "Refund" : what === "void" ? "Void" : "Release", danger: true, input: { label: "Reason" } });
        if (!reason) return;
        if (what === "refund") {
          const amt = await dialog.ask({ title: "Refund amount", ok: "Refund", danger: true, input: { label: "Amount ($)", placeholder: (r.amount / 100).toFixed(2) } });
          if (!amt) return;
          await api("POST", `/payments/${r.id}/refund`, { amountCents: Math.round(Number(amt) * 100), reason, idempotencyKey: key() });
        } else await api("POST", `/payments/${r.id}/void`, { reason, idempotencyKey: key() });
        toast(what === "refund" ? "Refunded" : what === "void" ? "Voided" : "Hold released");
      }
      rows.reload();
    } catch (e: any) { toast(e.message, "error"); }
  };

  const F = ({ k, label, type = "text", children }: { k: string; label: string; type?: string; children?: ReactNode }) => (
    <div className="field sm"><label>{label}</label>{children ?? <input type={type} value={draft[k] ?? ""} onChange={set(k)} />}</div>
  );
  return (
    <>
      <div className="chips">{VIEWS.map(([v, l]) => <button key={v} className={`chip ${v === view ? "active" : ""}`} onClick={() => setView(v)}>{l}</button>)}</div>
      <form className="panel filter-panel" onSubmit={(e) => { e.preventDefault(); setApplied(draft); }}>
        <div className="filterbar">
          {F({ k: "bdFrom", label: "Business date from", type: "date" })}
          {F({ k: "bdTo", label: "Business date to", type: "date" })}
          {F({ k: "guest", label: "Guest" })}
          {F({ k: "room", label: "Room" })}
          {F({ k: "last4", label: "Card last 4" })}
          {F({ k: "type", label: "Type", children: (
            <select value={draft.type} onChange={set("type")}><option value="">Any</option>{["sale", "authorization", "capture", "refund", "void"].map((x) => <option key={x}>{x}</option>)}</select>) })}
          {more && <>
            {F({ k: "from", label: "Taken from", type: "date" })}
            {F({ k: "to", label: "Taken to", type: "date" })}
            {F({ k: "batchStatus", label: "Batch status", children: (
              <select value={draft.batchStatus} onChange={set("batchStatus")}><option value="">Any</option><option value="none">Not batched</option><option>submitted</option><option>settled</option><option>mismatch</option></select>) })}
            {F({ k: "pmsBatch", label: "PMS batch #", type: "number" })}
            {F({ k: "processorBatch", label: "Processor batch" })}
            {F({ k: "txnId", label: "Transaction ID / ref" })}
            {F({ k: "authCode", label: "Auth code" })}
            {F({ k: "folio", label: "Folio #" })}
            {F({ k: "terminal", label: "Terminal / station" })}
            {F({ k: "employee", label: "Employee" })}
            {F({ k: "amountMin", label: "Amount from ($)", type: "number" })}
            {F({ k: "amountMax", label: "Amount to ($)", type: "number" })}
            {F({ k: "status", label: "Result", children: (
              <select value={draft.status} onChange={set("status")}><option value="">Any</option>{["approved", "declined", "error", "unknown", "pending"].map((x) => <option key={x}>{x}</option>)}</select>) })}
          </>}
          <div className="ar-actions">
            <button type="button" className="btn sm" onClick={() => setMore(!more)}>{more ? "Fewer filters" : "More filters"}</button>
            <button type="button" className="btn sm" onClick={() => { setDraft(EMPTY_FILTERS); setApplied(EMPTY_FILTERS); }}>Clear</button>
            <button className="btn sm primary">Search</button>
          </div>
        </div>
      </form>
      <div className="panel">
        <div className="panel-head"><div><h2>{VIEWS.find(([v]) => v === view)?.[1]}</h2><span>{rows.data ? `${rows.data.length} transaction(s)` : ""}</span></div><Exports path="/settlement/transactions" query={query} /></div>
        {!rows.data ? <Loading error={rows.error} /> : !rows.data.length ? <div className="empty-note">No card transactions match.</div> : (
          <SmartTable id="settlement-1"><table className="data-table compact">
            <thead><tr><th>Time</th><th>Bus. date</th><th>Type</th><th>Result</th><th className="r">Amount</th><th>Card</th><th>Auth</th><th>Processor ref</th><th>Guest / room</th><th>Folio</th><th>Terminal</th><th>Employee</th><th>Batch</th><th></th></tr></thead>
            <tbody>{rows.data.map((r) => (
              <tr key={r.id} className={r.status !== "approved" ? "row-warn" : ""}>
                <td>{new Date(r.time).toLocaleString()}</td><td>{r.businessDate}</td>
                <td>{r.type}{r.mode === "Test" && <TestBadge>Test</TestBadge>}</td><td>{r.status}</td>
                <td className="r">{dollars(r.amount)}{r.openAmount != null && r.openAmount !== r.amount && <small className="muted" style={{ display: "block" }}>{dollars(r.openAmount)} open</small>}</td>
                <td>{r.card}</td><td>{r.authCode ?? ""}</td><td className="wrap">{r.reference ?? ""}</td>
                <td>{r.reservationId ? <a href={`#/reservations/${r.reservationId}`}>{r.guest}</a> : r.guest ?? ""} {r.room && <small className="muted">· {r.room}</small>}</td>
                <td>{r.folio ?? ""}</td><td>{r.terminal}</td><td>{r.employee ?? ""}</td>
                <td>{r.batch}{r.batchStatus && <small className="muted"> {r.batchStatus}</small>}</td>
                <td className="action-row">
                  {r.status === "approved" && r.rawType === "authorization" && (r.openAmount ?? 0) > 0 && can("payment.take") && r.folioId && <button className="btn sm" onClick={() => act(r, "capture")}>Capture</button>}
                  {r.status === "approved" && r.rawType === "authorization" && (r.openAmount ?? 0) > 0 && can("payment.void") && <button className="btn sm" onClick={() => act(r, "release")}>Release</button>}
                  {r.status === "approved" && ["sale", "capture"].includes(r.rawType) && !r.batchId && can("payment.void") && r.purpose === "folio" && <button className="btn sm" onClick={() => act(r, "void")}>Void</button>}
                  {r.status === "approved" && ["sale", "capture"].includes(r.rawType) && can("folio.refund") && r.purpose === "folio" && <button className="btn sm" onClick={() => act(r, "refund")}>Refund</button>}
                  {r.status === "approved" && <a className="btn sm" href={`/api/payments/${r.id}/receipt`} target="_blank" rel="noreferrer">Receipt</a>}
                </td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </div>
    </>
  );
}

// ================================================================ Batches
function Batches() {
  const [status, setStatus] = useState("unsettled");
  const [f, setF] = useState({ from: "", to: "", pmsBatch: "", processorBatch: "" });
  const query = qs({ status: status === "all" ? "" : status, ...f });
  const rows = useLoad<any[]>(`/settlement/batches?${query}`);
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("open"));
  return (
    <>
      <div className="chips">{[["unsettled", "Unsettled"], ["held", "Held"], ["settled", "Settled"], ["mismatch", "Differences"], ["all", "All batches"]].map(([v, l]) => <button key={v} className={`chip ${v === status ? "active" : ""}`} onClick={() => setStatus(v!)}>{l}</button>)}</div>
      <div className="panel filter-panel"><div className="filterbar">
        <div className="field sm"><label>Business date from</label><input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></div>
        <div className="field sm"><label>to</label><input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></div>
        <div className="field sm"><label>PMS batch #</label><input type="number" value={f.pmsBatch} onChange={(e) => setF({ ...f, pmsBatch: e.target.value })} /></div>
        <div className="field sm"><label>Processor batch</label><input value={f.processorBatch} onChange={(e) => setF({ ...f, processorBatch: e.target.value })} /></div>
      </div></div>
      <div className="panel">
        <div className="panel-head"><div><h2>Batches</h2><span>{rows.data ? `${rows.data.length} batch(es)` : ""}</span></div><Exports path="/settlement/batches" query={query} /></div>
        {!rows.data ? <Loading error={rows.error} /> : !rows.data.length ? <div className="empty-note">No batches match.</div> : (
          <SmartTable id="settlement-2"><table className="data-table compact">
            <thead><tr><th>PMS #</th><th>Bus. date</th><th>Status</th><th>Processor batch</th><th className="r">Txns</th><th className="r">Sales</th><th className="r">Refunds</th><th className="r">Voids</th><th className="r">Net</th><th className="r">Processor</th><th className="r">Bank</th><th>Closed</th></tr></thead>
            <tbody>{rows.data.map((b) => (
              <tr key={b.id} className={`clickable ${b.status === "mismatch" || b.status === "held" ? "row-warn" : ""}`} onClick={() => setOpen(b.id)}>
                <td><b>#{b.pmsBatchNumber}</b></td><td>{b.businessDate}</td>
                <td><span className={`pill ${b.status === "settled" ? "green" : b.status === "mismatch" || b.status === "held" ? "red" : "orange"}`}>{b.status}</span>{b.mode === "simulate" && <TestBadge>Test</TestBadge>}</td>
                <td>{b.processorBatchId ?? "—"}</td><td className="r">{b.transactionCount ?? ""}</td>
                <td className="r">{dollars(b.grossSalesCents)}</td><td className="r">{dollars(b.refundsCents)}</td><td className="r">{dollars(b.voidsCents)}</td>
                <td className="r"><b>{dollars(b.net)}</b></td>
                <td className={`r ${b.processorDifference ? "text-due" : ""}`}>{dollars(b.processorTotalCents)}</td>
                <td className={`r ${b.bankDifference ? "text-due" : ""}`}>{dollars(b.bankDepositCents)}</td>
                <td>{b.closedAt ? new Date(b.closedAt).toLocaleString() : ""} <small className="muted">{b.closedByName ?? "Night audit"}</small></td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </div>
      <Sheet open={!!open} onClose={() => setOpen(null)} wide>{open && <BatchDetail id={open} onChanged={rows.reload} />}</Sheet>
    </>
  );
}

/** Night audit's check before settling: every card transaction against the folios and deposits. */
function MatchCheck({ check, held, canRelease, onRelease }: { check: any; held: boolean; canRelease: boolean; onRelease: (force: boolean) => void }) {
  return (
    <div className={`match-check ${check.ok ? "ok" : "bad"}`}>
      <div className="match-head">
        <b>{check.ok ? "✓ Every card transaction matches the folios" : held ? "Held: numbers don't match" : "Settled anyway: numbers didn't match"}</b>
        <small className="muted">Checked {new Date(check.checkedAt).toLocaleString()} · {check.transactions} transaction(s)</small>
      </div>
      <div className="match-grid">
        <div><span>Card transactions (net)</span><b>{dollars(check.cardNetCents)}</b></div>
        <div><span>Card payments on folios</span><b>{dollars(check.folioNetCents)}</b></div>
        <div><span>Card deposits</span><b>{dollars(check.depositNetCents)}</b></div>
        <div className={check.differenceCents ? "diff" : ""}><span>Difference</span><b>{dollars(check.differenceCents)}</b></div>
      </div>
      {check.problems.length > 0 && <SmartTable id="settlement-3"><table className="data-table compact">
        <thead><tr><th>Date</th><th>Card</th><th>Type</th><th className="r">Amount</th><th className="r">Expected</th><th className="r">Found</th><th>Problem</th></tr></thead>
        <tbody>{check.problems.map((p: any) => (
          <tr key={p.paymentId}><td>{p.businessDate}</td><td>{p.card}</td><td>{p.type}{p.purpose === "deposit" ? " (deposit)" : ""}</td><td className="r">{dollars(p.amountCents)}</td>
            <td className="r">{dollars(p.expectedCents)}</td><td className="r">{p.foundCents == null ? "none" : dollars(p.foundCents)}</td><td className="wrap">{p.reason}</td></tr>
        ))}</tbody>
      </table></SmartTable>}
      {held && canRelease && <div className="action-row">
        <button type="button" className="btn primary" onClick={() => onRelease(false)}><RefreshCw size={16} /> Check again</button>
        <button type="button" className="btn danger" onClick={() => onRelease(true)}>Settle anyway…</button>
      </div>}
    </div>
  );
}

function BatchDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const d = useLoad<any>(`/settlement/batches/${id}`);
  const [f, setF] = useState({ processor: "", bank: "", bankDate: "", note: "" });
  const [busy, setBusy] = useState(false);
  if (!d.data) return <Loading error={d.error} />;
  const b = d.data;
  const toCents = (v: string) => (v.trim() === "" ? undefined : Math.round(Number(v) * 100));
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<any>("POST", `/settlement/batches/${id}/reconcile`, { processorTotalCents: toCents(f.processor), bankDepositCents: toCents(f.bank), bankDepositDate: f.bankDate || undefined, note: f.note || undefined });
      toast(r.withinTolerance ? "Recorded · totals match" : `Recorded · difference ${dollars(r.processorDifference)}`, r.withinTolerance ? "ok" : "error");
      setF({ processor: "", bank: "", bankDate: "", note: "" });
      d.reload(); onChanged();
    } catch (err: any) { toast(err.message, "error"); }
    finally { setBusy(false); }
  };
  const line = (k: string, v: number | null, strong = false) => <div className="co-line"><span>{k}</span>{strong ? <b>{v == null ? "—" : dollars(v)}</b> : <span>{v == null ? "—" : dollars(v)}</span>}</div>;
  return (
    <div className="sheet-form">
      <h2>Batch #{b.pmsBatchNumber} · {b.businessDate} {b.mode === "simulate" && <TestBadge />}</h2>
      <p className="muted">Status <b>{b.status}</b> · processor batch {b.processorBatchId ?? "—"} · closed {b.closedAt ? new Date(b.closedAt).toLocaleString() : "—"} by {b.closedByName ?? "night audit"}{b.settledAt ? ` · settled ${new Date(b.settledAt).toLocaleString()}` : ""}</p>
      <Exports path={`/settlement/batches/${id}`} query="" />
      {b.matchCheck && <MatchCheck check={b.matchCheck} held={b.status === "held"} canRelease={can("settlement.batch")} onRelease={async (force) => {
        let reason: string | null | undefined;
        if (force) {
          reason = await dialog.ask({ title: "Settle this batch anyway?", message: "The numbers don't match. The batch is sent for settlement as it is, and your reason is kept in the change history.", ok: "Settle anyway", danger: true, input: { label: "Reason (required)", multiline: true } });
          if (!reason) return;
        }
        try {
          const r = await api<any>("POST", `/settlement/batches/${id}/release`, { force, ...(reason ? { reason } : {}) });
          toast(r.released ? (r.check.ok ? "Numbers match · batch settled" : "Batch settled anyway") : `Still doesn't match: ${r.check.problems.length} transaction(s)`, r.released ? "ok" : "error");
          d.reload(); onChanged();
        } catch (err: any) { toast(err.message, "error"); }
      }} />}
      {b.exceptions.filter((x: string) => !/^(Held|Settled anyway): |: (Card|Folio|Deposit) /.test(x)).map((x: string, i: number) => <div key={i} className="info-box warn-box">{x}</div>)}
      <div className="co-box">
        {line("Sales and captures", b.grossSalesCents)}{line("Refunds", -(b.refundsCents ?? 0))}{line("Voids", -(b.voidsCents ?? 0))}
        {line("Net (OnePMS)", b.expectedTotalCents, true)}{line("Processor total", b.processorTotalCents)}{line("Bank deposit", b.bankDepositCents)}
      </div>
      {can("settlement.reconcile") && (
        <form onSubmit={save}>
          <h3>Record processor / bank totals</h3>
          <p className="hint">From the Shift4 portal and the bank statement. This only records numbers; no payment or folio changes.</p>
          <div className="form-grid">
            <div className="field"><label>Processor total ($)</label><input type="number" step="0.01" value={f.processor} onChange={(e) => setF({ ...f, processor: e.target.value })} /></div>
            <div className="field"><label>Bank deposit ($)</label><input type="number" step="0.01" value={f.bank} onChange={(e) => setF({ ...f, bank: e.target.value })} /></div>
            <div className="field"><label>Deposit date</label><input type="date" value={f.bankDate} onChange={(e) => setF({ ...f, bankDate: e.target.value })} /></div>
            <div className="field"><label>Note</label><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="e.g. fees $12.40 taken by Shift4" /></div>
          </div>
          <button className="btn primary" disabled={busy || (!f.processor && !f.bank)} style={{ marginTop: 10 }}>Record</button>
        </form>
      )}
      {b.reconciliations.length > 0 && <>
        <h3>Reconciliation history</h3>
        <SmartTable id="settlement-4"><table className="data-table compact">
          <thead><tr><th>When</th><th>By</th><th className="r">Processor</th><th className="r">Diff.</th><th className="r">Bank</th><th className="r">Bank − processor</th><th>Note</th></tr></thead>
          <tbody>{b.reconciliations.map((r: any) => (
            <tr key={r.id}><td>{new Date(r.createdAt).toLocaleString()}</td><td>{r.by}</td><td className="r">{dollars(r.processorTotalCents)}</td>
              <td className={`r ${r.processorDifferenceCents ? "text-due" : ""}`}>{dollars(r.processorDifferenceCents)}</td><td className="r">{dollars(r.bankDepositCents)}</td>
              <td className={`r ${r.bankDifferenceCents ? "text-due" : ""}`}>{dollars(r.bankDifferenceCents)}</td><td className="wrap">{r.note ?? ""}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      </>}
      <h3>Transactions ({b.transactions.length})</h3>
      <SmartTable id="settlement-5"><table className="data-table compact">
        <thead><tr><th>Time</th><th>Type</th><th className="r">Amount</th><th>Card</th><th>Auth</th><th>Guest</th><th>Room</th><th>Terminal</th><th>Employee</th></tr></thead>
        <tbody>{b.transactions.map((t: any) => (
          <tr key={t.id}><td>{new Date(t.time).toLocaleString()}</td><td>{t.type}</td><td className="r">{dollars(t.amount)}</td><td>{t.card}</td><td>{t.authCode ?? ""}</td><td>{t.guest ?? ""}</td><td>{t.room ?? ""}</td><td>{t.terminal}</td><td>{t.employee ?? ""}</td></tr>
        ))}</tbody>
      </table></SmartTable>
    </div>
  );
}

// ================================================================ Reconciliation
function Reconciliation() {
  const { me } = useMe();
  const back = (n: number) => { const d = new Date(me.businessDate + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  const [from, setFrom] = useState(back(30));
  const [to, setTo] = useState(me.businessDate);
  const query = qs({ from, to });
  const rows = useLoad<any[]>(`/settlement/reconciliation?${query}`);
  const diff = (v: number | null) => <td className={`r ${v ? "text-due" : ""}`}>{v == null ? "—" : dollars(v)}</td>;
  return (
    <>
      <div className="panel filter-panel"><div className="filterbar">
        <div className="field sm"><label>Business date from</label><input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></div>
        <div className="field sm"><label>to</label><input type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></div>
        <div className="ar-actions"><Exports path="/settlement/reconciliation" query={query} /></div>
      </div></div>
      <div className="panel">
        <div className="panel-head"><div><h2>OnePMS vs night audit vs Shift4 vs bank</h2><span>Differences are shown in red. Nothing here changes a payment or folio.</span></div></div>
        {!rows.data ? <Loading error={rows.error} /> : !rows.data.length ? <div className="empty-note">No card activity in these dates.</div> : (
          <div className="table-wrap"><table className="data-table compact">
            <thead><tr><th>Bus. date</th><th>Day closed</th><th className="r">PMS card net</th><th className="r">Folio card pmts</th><th>Batches</th><th className="r">Batch total</th><th className="r">Night audit batch</th><th className="r">Processor</th><th className="r">Bank</th><th className="r">PMS − batch</th><th className="r">Processor − batch</th><th className="r">Bank − processor</th><th className="r">Unbatched</th></tr></thead>
            <tbody>{rows.data.map((r) => (
              <tr key={r.businessDate}>
                <td>{r.businessDate}</td><td>{r.closed ? "Yes" : "No"}</td><td className="r">{dollars(r.pmsNet)}</td><td className="r">{dollars(r.folioCardPayments)}</td>
                <td>{r.batches.map((n: number) => `#${n}`).join(", ")}</td><td className="r">{dollars(r.batchTotal)}</td><td className="r">{r.nightAuditBatch == null ? "—" : dollars(r.nightAuditBatch)}</td>
                <td className="r">{r.processorTotal == null ? "—" : dollars(r.processorTotal)}</td><td className="r">{r.bankDeposit == null ? "—" : dollars(r.bankDeposit)}</td>
                {diff(r.pmsVsBatch)}{diff(r.batchVsProcessor)}{diff(r.processorVsBank)}<td className="r">{r.unbatched || ""}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
        <p className="hint" style={{ margin: 16 }}>PMS card net counts card sales, captures and deposits taken by card, less refunds and voids. Folio card payments leave out deposits held by card, so those two can differ on purpose.</p>
      </div>
    </>
  );
}

// ================================================================ Settings & reports
const SHIFT4_OPS: [string, string][] = [
  ["Sale, authorization, capture, void, refund", "Built and tested in Test mode. Live use needs Shift4 credentials and lodging certification."],
  ["Close batch from OnePMS", "Unknown until Shift4 confirms its approved interface supports it. Until then: Shift4 portal."],
  ["Read batch status and totals from Shift4", "Unknown until Shift4 confirms. Until then: type the totals under Batches → Reconcile."],
  ["Transaction lookup (no answer / timeout)", "Unknown until Shift4 confirms. Until then: look it up in the portal, then resolve by hand."],
  ["Bank deposits", "Not available from Shift4. Enter them from the bank statement."],
];

function SettingsTab() {
  const { can } = useMe();
  const toast = useToast();
  const { data, reload } = useLoad<any>("/interfaces");
  const [f, setF] = useState<any>(null);
  if (!data) return <Loading />;
  const cfg = f ?? { ...data.settlement.settings, toleranceDollars: (data.settlement.settings.toleranceCents / 100).toFixed(2) };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api("PUT", "/interfaces/settlement", { settings: { portalUrl: cfg.portalUrl.trim(), closeBatchAtNightAudit: cfg.closeBatchAtNightAudit, toleranceCents: Math.round(Number(cfg.toleranceDollars) * 100), requirePassword: cfg.requirePassword, unlockMinutes: Number(cfg.unlockMinutes) } });
      toast("Settlement settings saved"); setF(null); reload();
    } catch (err: any) { toast(err.message, "error"); }
  };
  const report = (id: string) => { try { localStorage.setItem("auditReports.id", id); } catch { /* private mode */ } window.location.hash = "#/reports/audit"; };
  return (
    <div className="grid">
      <form className="panel" onSubmit={save}>
        <div className="panel-head"><h2>Settlement settings</h2>{can("settings.devices") && <button className="btn primary">Save</button>}</div>
        <fieldset disabled={!can("settings.devices")} className="form-section" style={{ border: 0 }}>
          <div className="field"><label>Shift4 portal address</label><input type="url" placeholder="https://…" value={cfg.portalUrl} onChange={(e) => setF({ ...cfg, portalUrl: e.target.value })} />
            <small className="hint">The link staff use for anything OnePMS can't do through Shift4's approved interface.</small></div>
          <label className="check"><input type="checkbox" checked={cfg.closeBatchAtNightAudit} onChange={(e) => setF({ ...cfg, closeBatchAtNightAudit: e.target.checked })} /> Close the card batch when the day is closed</label>
          <div className="field"><label>Allowed difference before a batch is flagged ($)</label><input type="number" min={0} step="0.01" value={cfg.toleranceDollars} onChange={(e) => setF({ ...cfg, toleranceDollars: e.target.value })} /></div>
          <label className="check"><input type="checkbox" checked={cfg.requirePassword} onChange={(e) => setF({ ...cfg, requirePassword: e.target.checked })} /> Ask for the password again to open Settlement</label>
          <div className="field"><label>Lock again after (minutes without use)</label><input type="number" min={1} max={240} step={1} disabled={!cfg.requirePassword} value={cfg.unlockMinutes} onChange={(e) => setF({ ...cfg, unlockMinutes: e.target.value })} /></div>
        </fieldset>
      </form>
      <div className="panel">
        <div className="panel-head"><h2>What Shift4 must confirm</h2></div>
        <div className="table-wrap"><table className="data-table compact">
          <thead><tr><th>Operation</th><th>Status</th></tr></thead>
          <tbody>{SHIFT4_OPS.map(([a, b]) => <tr key={a}><td>{a}</td><td className="wrap">{b}</td></tr>)}</tbody>
        </table></div>
      </div>
      <div className="panel">
        <div className="panel-head"><h2>Reports</h2><button className="btn sm" onClick={reload}><RefreshCw size={14} /></button></div>
        <div className="panel-body action-row" style={{ flexWrap: "wrap" }}>
          <button className="btn sm" onClick={() => report("cc-capture")}>Credit card capture</button>
          <button className="btn sm" onClick={() => report("auth-release")}>End-of-day authorization release</button>
          <button className="btn sm" onClick={() => report("open-auth")}>Open authorizations</button>
          <button className="btn sm" onClick={() => report("voided")}>Voided transactions</button>
          <a className="btn sm" href="/api/settlement/batches?format=pdf">All batches (PDF)</a>
          <a className="btn sm" href="/api/settlement/transactions?view=unsettled&format=csv">Unsettled (CSV)</a>
        </div>
      </div>
    </div>
  );
}
