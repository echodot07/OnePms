/**
 * Administration → Integrations → Shift4 (not certified). Two separate systems:
 * - Developer Sandbox: dev.shift4.com TEST keys against api.shift4.com (test now).
 * - PMS Certification: Client GUID + Auth Token against api.shift4test.com (when Shift4 sends them).
 * Tabs: Sandbox · Webhooks · Transactions · Test Center · PMS Certification · Activity · Errors.
 * The browser never sees a secret key, the Client GUID, an Auth Token after it's sent, or any Access Token.
 */
import { useEffect, useState, type ReactNode } from "react";
import { CheckCircle2, Copy, CreditCard, FileCode, KeyRound, Play, Plug, Plus, RefreshCw, ShieldCheck, Trash2, Unplug, Webhook } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, Sheet, useDialog, useLoad, useMe, useToast } from "../ui";
import { TestBadge } from "./FrontDesk";
import { SmartTable } from "../smartTable";

const TABS = [
  { id: "sandbox", label: "Sandbox" }, { id: "webhooks", label: "Webhooks" }, { id: "transactions", label: "Transactions" }, { id: "tests", label: "Test Center" },
  { id: "pms", label: "PMS Certification" }, { id: "activity", label: "Activity" }, { id: "errors", label: "Errors" },
];
/** Older links (#/settings/shift4/connection etc.) still land on the right tab. */
const OLD: Record<string, string> = { connection: "pms", devices: "pms", certification: "pms", payments: "transactions" };
const ENV_LABEL: Record<string, string> = { mock: "MOCK", certification: "CERTIFICATION", production: "PRODUCTION", sandbox: "SANDBOX", sandbox_fake: "FAKE SANDBOX" };
const METHOD_LABEL: Record<string, string> = {
  commerce_engine_cloud: "Commerce Engine For Cloud (recommended)", host_direct: "Host Direct", hybrid: "Hybrid (Cloud for the terminal, Host Direct afterwards)",
  utg: "UTG (future)", commerce_engine_onprem: "Commerce Engine On-Premise (future)",
};
const RESULT: Record<string, [string, string]> = { passed: ["PASSED", "green"], failed: ["FAILED", "red"], blocked: ["BLOCKED", "orange"], not_run: ["NOT RUN", ""] };
const TXN: Record<string, [string, string]> = { approved: ["Approved", "green"], partial: ["Partial", "orange"], declined: ["Declined", "red"], error: ["Error", "red"], unknown: ["UNKNOWN", "orange"] };
const SBX: Record<string, [string, string]> = { succeeded: ["Succeeded", "green"], created: ["Created", "green"], failed: ["DECLINED / FAILED", "red"], unknown: ["UNKNOWN", "orange"], pending: ["Pending", "orange"] };
const EVT: Record<string, [string, string]> = { processed: ["Processed", "green"], ignored: ["Ignored", ""], rejected: ["Rejected", "red"], failed: ["Failed", "red"], received: ["Received", "orange"] };
const pill = (map: Record<string, [string, string]>, v: string) => <span className={`pill ${map[v]?.[1] ?? ""}`}>{map[v]?.[0] ?? v}</span>;
const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }) : "—");
const yes = (ok: boolean, good = "Configured", bad = "Missing") => <span className={`pill ${ok ? "green" : "orange"}`}>{ok ? good : bad}</span>;
const newKey = () => `ui-${crypto.randomUUID()}`;
const toCents = (v: string) => Math.round(Number(v.replace(/[$,\s]/g, "")) * 100);

function Panel({ title, sub, children, actions }: { title: string; sub?: string; children: ReactNode; actions?: ReactNode }) {
  return <div className="panel" style={{ marginBottom: 18 }}><div className="panel-head"><div><h2>{title}</h2>{sub && <span>{sub}</span>}</div>{actions}</div>{children}</div>;
}
function useRun() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <T,>(key: string, f: () => Promise<T>, ok?: string | ((r: T) => string)) => {
    setBusy(key);
    try { const r = await f(); if (ok) toast(typeof ok === "function" ? ok(r) : ok); return r; } catch (e: any) { toast(e.message, "error"); return null; } finally { setBusy(null); }
  };
  return { busy, run };
}
const Json = ({ v }: { v: unknown }) => <pre className="code-block">{JSON.stringify(v, null, 2)}</pre>;
function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return <div className="seg" style={{ display: "inline-flex", margin: "0 0 14px" }}>{options.map(([v, l]) => <button key={v} className={value === v ? "active" : ""} onClick={() => onChange(v)}>{l}</button>)}</div>;
}

export function Shift4Page() {
  const read = () => { const raw = (window.location.hash.split("/")[3] ?? "sandbox").split("?")[0]!; return OLD[raw] ?? raw; };
  const [sub, setSub] = useState(read);
  useEffect(() => {
    const h = () => setSub(read());
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);
  const tab = TABS.find((t) => t.id === sub)?.id ?? "sandbox";
  const info = useLoad<any>("/shift4");
  const env = info.data?.connection.environment;
  return (
    <>
      <div className="info-box warn-box" style={{ marginBottom: 14 }}>
        <b>Shift4 card payments</b> · two separate systems:{" "}
        <b>Developer Sandbox</b> <span className="pill orange">TEST MODE</span> (your dev.shift4.com test keys) and{" "}
        <b>PMS Certification</b> {env && <span className={`pill ${env === "production" ? "green" : "orange"}`}>{ENV_LABEL[env]}</span>} (Client GUID + Auth Token from Shift4's API Analyst).
        {" "}<b>OnePMS is not Shift4-certified.</b> Production stays blocked until Shift4 approves the official test script.
      </div>
      <nav className="subnav" aria-label="Shift4">
        {TABS.map((t) => <a key={t.id} className={`subnav-link ${tab === t.id ? "active" : ""}`} href={`#/settings/shift4/${t.id}`}>{t.label}</a>)}
      </nav>
      {tab === "sandbox" && <SandboxTab />}
      {tab === "webhooks" && <WebhooksTab />}
      {tab === "transactions" && <TransactionsTab />}
      {tab === "tests" && <TestCenterTab canRunPms={!!info.data?.can.config} />}
      {tab === "pms" && <PmsTab info={info} />}
      {tab === "activity" && <ActivityTab />}
      {tab === "errors" && <ErrorsTab />}
    </>
  );
}

// ================================================================ Sandbox
function SandboxTab() {
  const { data, error, reload } = useLoad<any>("/shift4/sandbox");
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [keys, setKeys] = useState({ secretKey: "", publicKey: "" });
  const [test, setTest] = useState<any>(null);
  const [payOpen, setPayOpen] = useState(false);
  if (!data) return <Loading error={error} />;
  const cfg = data.can.config;
  const saveKeys = async () => {
    const body: any = {};
    if (keys.secretKey.trim()) body.secretKey = keys.secretKey.trim();
    if (keys.publicKey.trim()) body.publicKey = keys.publicKey.trim();
    const r = await run("keys", () => api("PUT", "/shift4/sandbox/keys", body), "Saved (encrypted). It won't be shown again.");
    setKeys({ secretKey: "", publicKey: "" }); // never kept in the page
    if (r) reload();
  };
  const remove = async (which: "secretKey" | "publicKey") => {
    if (!(await dialog.confirm({ title: `Remove the saved ${which === "secretKey" ? "secret" : "public"} key?`, message: "Sandbox calls stop until a key is saved again (a server environment variable still wins).", ok: "Remove", danger: true }))) return;
    if (await run("rm" + which, () => api("PUT", "/shift4/sandbox/keys", { [which]: null }), "Removed")) reload();
  };
  const src = (k: any) => (k.source === "environment" ? "server environment" : k.source === "saved" ? "saved here (encrypted)" : "");
  return (
    <>
      <Panel title="Shift4 Developer Sandbox" sub={`Your dev.shift4.com TEST keys against ${data.apiUrl}. Test cards only; no real money moves.`}
        actions={<span className="action-row">
          <button className="btn primary" disabled={!!busy || !data.secretKey.usable} onClick={async () => { setTest(await run("test", () => api<any>("POST", "/shift4/sandbox/test-connection"))); reload(); }}><Plug size={16} /> {busy === "test" ? "Testing…" : "Test API Connection"}</button>
        </span>}>
        <div className="form-section">
          <div className="shr-grid">
            <Field label="Environment"><div className="plain-value"><span className="pill orange">{data.environment}</span></div></Field>
            <Field label="Connection"><div className="plain-value">{yes(data.connected, "Connected", "Not connected")}</div></Field>
            <Field label="Public key" hint={data.publicKey.configured ? `${data.publicKey.hint} · ${src(data.publicKey)}. Kept on the server (OnePMS doesn't need it in the browser).` : "Optional for now."}><div className="plain-value">{yes(data.publicKey.configured)}</div></Field>
            <Field label="Secret key" hint={data.secretKey.configured ? `${data.secretKey.hint} · ${src(data.secretKey)}` : "Needed for every sandbox call."}><div className="plain-value">{yes(data.secretKey.usable, "Configured", data.secretKey.configured ? "Not usable" : "Missing")}</div></Field>
            <Field label="Webhook" hint={data.webhook.configured ? `URL ending ${data.webhook.hint}` : "Webhooks tab → Create webhook URL"}><div className="plain-value">{yes(data.webhook.configured)}</div></Field>
            <Field label="Last successful API request"><div className="plain-value">{when(data.lastSuccessAt)}</div></Field>
            <Field label="Last webhook received"><div className="plain-value">{when(data.lastWebhookAt)}</div></Field>
            <Field label="Last error"><div className="plain-value">{data.lastError ? <>{data.lastError} <small className="muted">{when(data.lastErrorAt)}</small></> : "—"}</div></Field>
          </div>
          {data.problems.length > 0 && <div className="form-error" style={{ marginTop: 12 }}>{data.problems.map((p: string) => <div key={p}>⚠️ {p}</div>)}</div>}
          {test && <div className={test.ok ? "info-box" : "form-error"} style={{ marginTop: 12 }}>
            <b>{test.message}</b>
            <ul className="plain-list">{test.checks.map((c: any) => <li key={c.name}>{c.ok ? "✅" : "❌"} {c.name}{c.detail ? <small className="muted"> ({c.detail})</small> : null}</li>)}</ul>
            <small className="muted">Response time {test.durationMs} ms · correlation <a href={`#/settings/shift4/activity?c=${test.correlationId}`} className="mono">{test.correlationId.slice(0, 8)}</a></small>
          </div>}
        </div>
      </Panel>

      <Panel title="Test tools" sub={data.testCardNote}>
        <div className="form-section">
          <div className="action-row" style={{ flexWrap: "wrap" }}>
            <button className="btn primary" disabled={!cfg || !data.secretKey.usable} onClick={() => setPayOpen(true)}><CreditCard size={16} /> Create Test Payment</button>
            <button className="btn" disabled={!cfg || !data.secretKey.usable || !!busy} onClick={() => run("cust", () => api<any>("POST", "/shift4/sandbox/customers", { card: "visa_success", requestKey: newKey() }), (r: any) => `Customer: ${r.txn.status}`)}>Create Test Customer</button>
            <button className="btn" disabled={!cfg || !data.secretKey.usable || !!busy} onClick={() => run("tok", () => api<any>("POST", "/shift4/sandbox/tests/sbx_pay_token/run", { target: "sandbox" }), (r: any) => `Tokenization test: ${r.result.toUpperCase()}`)}>Create Test Token</button>
            <a className="btn" href="#/settings/shift4/transactions">Retrieve Test Transaction</a>
            <a className="btn" href="#/settings/shift4/webhooks"><Webhook size={16} /> Configure Webhook</a>
            {cfg && <button className="btn danger" disabled={!!busy} onClick={async () => {
              const typed = await dialog.ask({ title: "Clear sandbox test data?", message: "Deletes sandbox transactions, webhook events and sandbox errors, and removes Shift4 test reservations. The activity log is kept.", ok: "Clear", danger: true, input: { label: "Type CLEAR SANDBOX", placeholder: "CLEAR SANDBOX" } });
              if (typed != null) run("clear", () => api<any>("POST", "/shift4/sandbox/clear", { confirm: typed }), (r: any) => `Cleared ${r.transactions} transaction(s), ${r.events} event(s)`).then(reload);
            }}><Trash2 size={16} /> Clear Sandbox Test Data</button>}
          </div>
          <p className="hint">Official test cards: <a href={data.docs.testCards} target="_blank" rel="noreferrer">dev.shift4.com/docs/testing</a>. OnePMS only lets you pick from that list; a card number can't be typed.</p>
        </div>
      </Panel>

      {cfg && <Panel title="Keys (Rotate Local Stored Credentials)" sub="Paste from dev.shift4.com → Developers → API keys (TEST mode). Saved encrypted on the server, never shown again. Live keys are refused.">
        <div className="form-section">
          <div className="shr-grid">
            <Field label="Secret key (sk_test_…)" hint="This hotel's own key. Typing a new one replaces the saved key.">
              <input type="password" autoComplete="off" value={keys.secretKey} onChange={(e) => setKeys({ ...keys, secretKey: e.target.value })} placeholder={data.secretKey.configured ? "•••••••• (saved)" : ""} />
            </Field>
            <Field label="Public key (pk_test_…)" hint="Optional. Kept server-side.">
              <input type="password" autoComplete="off" value={keys.publicKey} onChange={(e) => setKeys({ ...keys, publicKey: e.target.value })} placeholder={data.publicKey.configured ? "•••••••• (saved)" : ""} />
            </Field>
          </div>
          <div className="action-row" style={{ marginTop: 12, flexWrap: "wrap" }}>
            <button className="btn primary" disabled={!!busy || (!keys.secretKey.trim() && !keys.publicKey.trim())} onClick={saveKeys}><KeyRound size={16} /> Save keys</button>
            {data.secretKey.source === "saved" && <button className="btn" onClick={() => remove("secretKey")}>Remove saved secret key</button>}
            {data.publicKey.source === "saved" && <button className="btn" onClick={() => remove("publicKey")}>Remove saved public key</button>}
          </div>
        </div>
      </Panel>}
      <div className="warn-box"><ShieldCheck size={14} /> {data.disclaimer}</div>
      <Sheet open={payOpen} onClose={() => setPayOpen(false)}>{payOpen && <TestPaymentForm cards={data.testCards} onDone={() => setPayOpen(false)} />}</Sheet>
    </>
  );
}

function TestPaymentForm({ cards, onDone }: { cards: any[]; onDone: () => void }) {
  const { busy, run } = useRun();
  const [f, setF] = useState({ operation: "sale", amount: "1.00", card: "visa_success" });
  const [out, setOut] = useState<any>(null);
  const [requestKey] = useState(newKey); // one key per form: pressing twice can't charge twice
  const cents = toCents(f.amount);
  return (
    <div className="sheet-form">
      <h2>Create test payment</h2>
      <p className="muted">Sandbox only (TEST MODE). Uses a Shift4 official test card.</p>
      <div className="shr-grid">
        <Field label="Type"><select value={f.operation} onChange={(e) => setF({ ...f, operation: e.target.value })}><option value="sale">Sale (charge now)</option><option value="authorization">Authorization (hold, capture later)</option></select></Field>
        <Field label="Amount (USD)" hint="Smallest allowed: $0.50"><input value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} inputMode="decimal" /></Field>
        <Field label="Test card" wide><select value={f.card} onChange={(e) => setF({ ...f, card: e.target.value })}>{cards.map((c) => <option key={c.key} value={c.key}>{c.label} (••{c.last4})</option>)}</select></Field>
      </div>
      {out && <div className={out.txn.status === "succeeded" ? "info-box" : "form-error"} style={{ marginTop: 12 }}>
        {out.duplicate ? "Already sent: showing the first result (not charged again). " : ""}{pill(SBX, out.txn.status)} {out.txn.failureMessage ?? ""} <small className="muted mono">{out.txn.shift4Id ?? ""}</small>
      </div>}
      <div className="action-row" style={{ marginTop: 12 }}>
        <button className="btn primary" disabled={!!busy || !(cents >= 50)} onClick={async () => setOut(await run("pay", () => api<any>("POST", "/shift4/sandbox/payments", { operation: f.operation, amountCents: cents, card: f.card, requestKey })))}>{busy ? "Sending…" : `Send ${dollars(cents || 0)}`}</button>
        <button className="btn" onClick={onDone}>{out ? "Done" : "Cancel"}</button>
        {out && <a className="btn" href="#/settings/shift4/transactions" onClick={onDone}>Open transactions</a>}
      </div>
    </div>
  );
}

// ================================================================ Webhooks
function WebhooksTab() {
  const st = useLoad<any>("/shift4/sandbox");
  const list = useLoad<any[]>("/shift4/sandbox/webhooks");
  const dialog = useDialog();
  const toast = useToast();
  const { busy, run } = useRun();
  const [url, setUrl] = useState<string | null>(null);
  if (!st.data) return <Loading error={st.error} />;
  const cfg = st.data.can.config;
  const make = async () => {
    if (st.data.webhook.configured && !(await dialog.confirm({ title: "Replace the webhook URL?", message: "The old URL stops working. Update it in the Shift4 dashboard too.", ok: "Replace", danger: true }))) return;
    const r = await run("url", () => api<any>("POST", "/shift4/sandbox/webhook-url"));
    if (r) { setUrl(r.url); st.reload(); }
  };
  const privateHost = url ? /\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url) : false;
  return (
    <>
      <Panel title="Webhook" sub="Shift4 doesn't sign webhooks, so OnePMS takes only the event id and fetches the event back from Shift4 with your secret key before changing anything. Each event is processed once."
        actions={cfg && <span className="action-row">
          <button className="btn primary" disabled={!!busy} onClick={make}><Webhook size={16} /> {st.data.webhook.configured ? "Replace webhook URL" : "Create webhook URL"}</button>
          {st.data.webhook.configured && <button className="btn" onClick={async () => { if (await dialog.confirm({ title: "Turn off the webhook URL?", message: "Deliveries to it will be refused.", ok: "Turn off", danger: true })) run("rm", () => api("POST", "/shift4/sandbox/webhook-url/remove"), "Webhook URL removed").then(st.reload); }}>Turn off</button>}
        </span>}>
        <div className="form-section">
          <div className="shr-grid">
            <Field label="Webhook URL">{<div className="plain-value">{yes(st.data.webhook.configured)} {st.data.webhook.hint && <small className="muted mono">…{st.data.webhook.hint}</small>}</div>}</Field>
            <Field label="Last webhook received"><div className="plain-value">{when(st.data.lastWebhookAt)}</div></Field>
          </div>
          {url && <div className="info-box" style={{ marginTop: 12 }}>
            <b>Copy it now: it's shown only once.</b>
            <pre className="code-block">{url}</pre>
            <button className="btn sm" onClick={() => { navigator.clipboard?.writeText(url).then(() => toast("Copied"), () => toast("Copy it by hand", "error")); }}><Copy size={14} /> Copy</button> <button className="btn sm" onClick={() => setUrl(null)}>Hide</button>
            <ol className="plain-list" style={{ marginTop: 8 }}>
              <li>1️⃣ dev.shift4.com → Webhooks (TEST mode) → add endpoint → paste this URL.</li>
              <li>2️⃣ Pick the charge events (succeeded, failed, captured, refunded; disputes if offered).</li>
              <li>3️⃣ Test Center → Webhooks → Run SANDBOX.</li>
            </ol>
            {privateHost && <div className="form-error">⚠️ This is a private network address: Shift4 can't reach it from the internet. OnePMS needs a public HTTPS address for webhooks.</div>}
          </div>}
        </div>
      </Panel>
      <Panel title="Webhook activity" sub="Newest first. Replays and duplicates only raise the delivery count." actions={<button className="btn sm" onClick={list.reload}><RefreshCw size={14} /> Refresh</button>}>
        {!list.data ? <Loading error={list.error} /> : !list.data.length ? <div className="empty-note">No webhooks received yet.</div> : (
          <SmartTable id="settingsshift4-1"><table className="data-table compact">
            <thead><tr><th>Received</th><th>Event type</th><th>Event ID</th><th>Status</th><th>Verified</th><th>Transaction</th><th>Reservation</th><th>Folio</th><th className="num">Deliveries</th><th>Error</th><th /></tr></thead>
            <tbody>{list.data.map((e) => (
              <tr key={e.id}><td>{when(e.receivedAt)}{e.fake && <span className="test-badge">Fake</span>}</td><td>{e.eventType ?? ""}</td><td className="mono">{e.eventId}</td><td>{pill(EVT, e.status)}</td><td>{e.verified ? "✅" : "—"}</td>
                <td>{e.transactionId ? <>{e.txnOperation} {e.txnAmount != null ? dollars(e.txnAmount) : ""}</> : ""}</td>
                <td>{e.reservationId ? <a href={`#/reservations/${e.reservationId}`}>{e.confirmationNumber ?? "Open"}</a> : ""}</td>
                <td>{e.folioId ? <a href={`#/reservations/${e.reservationId}?panel=folio`}>{e.folioNumber ?? "Open"}</a> : ""}</td>
                <td className="num">{e.deliveryCount}</td><td className="wrap" style={{ maxWidth: 260 }}>{e.error ?? ""}</td>
                <td>{e.status === "failed" && cfg && <button className="btn sm" disabled={busy === e.id} onClick={() => run(e.id, () => api<any>("POST", `/shift4/sandbox/webhooks/${e.id}/process`), (r: any) => r.message).then(list.reload)}>Process again</button>}</td></tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </Panel>
    </>
  );
}

// ================================================================ Transactions (Sandbox | PMS)
function TransactionsTab() {
  const [which, setWhich] = useState<"sandbox" | "pms">("sandbox");
  return <><Seg value={which} options={[["sandbox", "Developer Sandbox"], ["pms", "PMS (MOCK / CERTIFICATION)"]]} onChange={setWhich} />{which === "sandbox" ? <SandboxTransactions /> : <PaymentsTab />}</>;
}
function SandboxTransactions() {
  const { can } = useMe();
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [fake, setFake] = useState(false);
  const list = useLoad<any[]>(`/shift4/sandbox/transactions?fake=${fake ? "all" : "0"}`);
  const act = (id: string, path: string, body: object, label: string) => run(id + path, () => api<any>("POST", `/shift4/sandbox/transactions/${id}/${path}`, body), (r: any) => r.message ?? `${label}: ${r.txn.status}`).then(list.reload);
  return (
    <Panel title="Sandbox transactions" sub="Charges, captures, refunds, tokens and customers made in the Shift4 sandbox. Card numbers are never stored: brand and last 4 only."
      actions={<label className="check"><input type="checkbox" checked={fake} onChange={(e) => setFake(e.target.checked)} /> Include fake-sandbox tests</label>}>
      {!list.data ? <Loading error={list.error} /> : !list.data.length ? <div className="empty-note">No sandbox transactions yet. Sandbox tab → Create Test Payment.</div> : (
        <SmartTable id="settingsshift4-2"><table className="data-table compact">
          <thead><tr><th>Time</th><th>Operation</th><th className="num">Amount</th><th>Card</th><th>Status</th><th>Shift4 ID</th><th>Reservation</th><th>HTTP</th><th /></tr></thead>
          <tbody>{list.data.map((t) => (
            <tr key={t.id}>
              <td>{when(t.createdAt)}</td><td>{t.operation}{t.fake && <span className="test-badge">Fake</span>}</td>
              <td className="num">{t.amountCents != null ? dollars(t.amountCents) : ""}{t.refundedCents ? <small className="muted" style={{ display: "block" }}>refunded {dollars(t.refundedCents)}</small> : null}</td>
              <td>{t.cardBrand ?? ""} {t.cardLast4 ? `••${t.cardLast4}` : ""}</td>
              <td>{pill(SBX, t.status)}{t.operation === "authorization" && t.status === "succeeded" && <small className="muted"> {t.captured ? "captured" : "not captured"}</small>}
                {t.needsReconciliation && !t.reconciledAt && <span className="pill orange" style={{ marginLeft: 4 }}>Reconcile</span>}
                {t.failureMessage && <small className="muted" style={{ display: "block" }}>{t.failureCode ? `${t.failureCode}: ` : ""}{t.failureMessage}</small>}</td>
              <td className="mono">{t.shift4Id ?? t.reference ?? ""}</td>
              <td>{t.reservationId ? <a href={`#/reservations/${t.reservationId}`}>{t.confirmationNumber ?? "Open"}</a> : ""}</td><td>{t.httpStatus ?? "—"}</td>
              <td><span className="action-row">
                {t.kind === "charge" && t.operation === "authorization" && t.status === "succeeded" && !t.captured && can("shift4.config") && <button className="btn sm" disabled={!!busy} onClick={() => act(t.id, "capture", { requestKey: newKey() }, "Capture")}>Capture</button>}
                {t.kind === "charge" && ["sale", "authorization"].includes(t.operation) && t.status === "succeeded" && (t.operation === "sale" || t.captured) && (t.refundedCents ?? 0) < t.amountCents && can("shift4.config") && <button className="btn sm" disabled={!!busy} onClick={async () => {
                  const v = await dialog.ask({ title: "Refund (sandbox)", message: `Up to ${dollars(t.amountCents - (t.refundedCents ?? 0))}. The original charge stays in the history.`, ok: "Refund", input: { label: "Amount (USD)", placeholder: ((t.amountCents - (t.refundedCents ?? 0)) / 100).toFixed(2) } });
                  const cents = v ? toCents(v) : 0;
                  if (cents > 0) act(t.id, "refund", { amountCents: cents, requestKey: newKey() }, "Refund");
                }}>Refund</button>}
                {(t.kind === "charge" || t.kind === "refund") && can("shift4.reconcile") && (t.shift4Id || t.status === "unknown") && <button className="btn sm" disabled={!!busy} onClick={() => act(t.id, "check", {}, "Check")}><RefreshCw size={14} /> Check with Shift4</button>}
                <a className="btn sm" href={`#/settings/shift4/activity?c=${t.correlationId}`}>Log</a>
              </span></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      )}
      <p className="hint" style={{ margin: "8px 20px 16px" }}>Void: not available. TODO(SHIFT4-DOCS): the developer API documents refunds but no void/cancel operation. Capture takes the full authorized amount (a smaller capture isn't documented).</p>
    </Panel>
  );
}

// ================================================================ Test Center (Sandbox | PMS)
function TestCenterTab({ canRunPms }: { canRunPms: boolean }) {
  const [which, setWhich] = useState<"sandbox" | "pms">("sandbox");
  return <><Seg value={which} options={[["sandbox", "Developer Sandbox"], ["pms", "PMS (MOCK / CERTIFICATION)"]]} onChange={setWhich} />{which === "sandbox" ? <SandboxTests /> : <PmsTestsTab canRun={canRunPms} />}</>;
}
function SandboxTests() {
  const st = useLoad<any>("/shift4/sandbox");
  const { data, error, reload } = useLoad<any>("/shift4/sandbox/tests");
  const { busy, run } = useRun();
  const [detail, setDetail] = useState<string | null>(null);
  if (!data || !st.data) return <Loading error={error ?? st.error} />;
  const canRun = st.data.can.config, ready = st.data.secretKey.usable;
  const sections = [...new Set(data.results.map((r: any) => r.section))] as string[];
  const one = (key: string, target: "sandbox" | "fake") => run(key + target, () => api<any>("POST", `/shift4/sandbox/tests/${key}/run`, { target }), (r: any) => `${r.result.toUpperCase()}`).then(reload);
  const all = (target: "sandbox" | "fake") => run("all" + target, () => api<any>("POST", "/shift4/sandbox/tests/run-all", { target }), (r: any) => `${r.passed} passed · ${r.failed} failed · ${r.blocked} blocked`).then(reload);
  const cell = (r: any, x: any, why: string | null) => why && x.result === "not_run" ? <span title={why}>{pill(RESULT, "blocked")} <small className="muted">{why}</small></span>
    : <>{pill(RESULT, x.result)} <small className="muted">{when(x.at)}{x.durationMs != null ? ` · ${x.durationMs} ms` : ""}</small></>;
  return (
    <>
      <div className="warn-box" style={{ marginBottom: 10 }}><ShieldCheck size={14} /> {data.disclaimer}</div>
      <div className="info-box" style={{ marginBottom: 14 }}><CreditCard size={14} /> <b>{data.testCardNote}</b> Source: <a href={data.testCardsDoc} target="_blank" rel="noreferrer">dev.shift4.com/docs/testing</a></div>
      <Panel title="SHIFT4 DEVELOPER SANDBOX TEST CENTER" sub="SANDBOX = Shift4's real sandbox with your TEST keys. FAKE = offline fake sandbox for failures Shift4's sandbox can't be told to produce. Each test checks what OnePMS saved."
        actions={canRun && <span className="action-row">
          <button className="btn primary" disabled={!ready || !!busy} title={ready ? "" : "Add the TEST secret key first"} onClick={() => all("sandbox")}><Play size={16} /> {busy === "allsandbox" ? "Running… (webhook tests wait up to 25 s)" : "Run all SANDBOX"}</button>
          <button className="btn" disabled={!!busy} onClick={() => all("fake")}><Play size={16} /> {busy === "allfake" ? "Running…" : "Run all FAKE"}</button>
        </span>}>
        {sections.map((sec) => (
          <div key={sec}>
            <div className="admin-group" style={{ margin: "12px 20px 6px" }}>{sec}</div>
            <SmartTable id="settingsshift4-3"><table className="data-table compact">
              <thead><tr><th>Test</th><th>SHIFT4 SANDBOX</th><th>FAKE SANDBOX</th><th /></tr></thead>
              <tbody>{data.results.filter((r: any) => r.section === sec).map((r: any) => (
                <tr key={r.key}>
                  <td>{r.label}</td><td>{cell(r, r.real, r.sandbox)}</td><td>{cell(r, r.fakeRun, r.fake)}</td>
                  <td><span className="action-row">
                    {canRun && !r.sandbox && <button className="btn sm" disabled={!ready || !!busy} onClick={() => one(r.key, "sandbox")}>Run SANDBOX</button>}
                    {canRun && !r.fake && <button className="btn sm" disabled={!!busy} onClick={() => one(r.key, "fake")}>Run FAKE</button>}
                    {(r.real.id || r.fakeRun.id) && <button className="btn sm" onClick={() => setDetail(r.real.id ?? r.fakeRun.id)}>Details</button>}
                  </span></td>
                </tr>
              ))}</tbody>
            </table></SmartTable>
          </div>
        ))}
      </Panel>
      <Sheet open={!!detail} wide onClose={() => setDetail(null)}>{detail && <RunDetail id={detail} label={data.results.find((r: any) => r.real.id === detail || r.fakeRun.id === detail)?.label} />}</Sheet>
    </>
  );
}

// ================================================================ PMS Certification
function PmsTab({ info }: { info: ReturnType<typeof useLoad<any>> }) {
  const sbx = useLoad<any>("/shift4/sandbox");
  const [part, setPart] = useState<"overview" | "connection" | "devices" | "certification">(() => {
    const raw = (window.location.hash.split("/")[3] ?? "").split("?")[0]!;
    return raw === "devices" ? "devices" : raw === "certification" ? "certification" : raw === "connection" ? "connection" : "overview";
  });
  const d = info.data;
  return (
    <>
      <Seg value={part} options={[["overview", "Overview"], ["connection", "Connection"], ["devices", "Devices"], ["certification", "Certification record"]]} onChange={setPart} />
      {part === "overview" && (!d || !sbx.data ? <Loading error={info.error ?? sbx.error} /> : <>
        <Panel title="PMS Certification" sub="The official Shift4 program for OnePMS as a hotel PMS. Separate from the Developer Sandbox.">
          <div className="form-section">
            <div className="shr-grid">
              <Field label="Developer Sandbox"><div className="plain-value">{sbx.data.secretKey.usable ? <span className="pill green">READY / TESTABLE</span> : <span className="pill orange">NOT SET UP</span>}</div></Field>
              <Field label="Official Shift4 PMS Certification"><div className="plain-value"><span className={`pill ${d.certificationStatus === "approved" || d.certificationStatus === "production_enabled" ? "green" : "orange"}`}>{STATUS_LABEL[d.certificationStatus] ?? d.certificationStatus}</span></div></Field>
            </div>
            {d.credentialsMessage && <div className="form-error" style={{ marginTop: 12 }}>⚠️ {d.credentialsMessage}</div>}
            <h3 style={{ marginTop: 16 }}>Required for official certification</h3>
            <ul className="plain-list">
              <li>⚠️ API Analyst (assigned by Shift4)</li>
              <li>{d.clientGuidConfigured ? "✅" : "⚠️"} Client GUID (server setting SHIFT4_CLIENT_GUID)</li>
              <li>{d.tokens.certification.configured ? "✅" : "⚠️"} Certification Auth Token → Access Token Exchange</li>
              <li>⚠️ Official certification test script (from the Analyst)</li>
              <li>⚠️ Commerce Engine / terminal provisioning</li>
              <li>{d.certificationStatus === "approved" || d.certificationStatus === "production_enabled" ? "✅" : "⚠️"} Shift4 approval</li>
            </ul>
            <p className="hint">Sandbox keys (sk_test_/pk_test_) are never sent to the certification API ({d.urls.certification}); it only accepts the Client GUID + Auth Token exchange.</p>
          </div>
        </Panel>
        <div className="warn-box"><ShieldCheck size={14} /> Passing Developer Sandbox tests does NOT mean OnePMS is Shift4 certified.</div>
      </>)}
      {part === "connection" && <ConnectionTab info={info} />}
      {part === "devices" && <DevicesTab canEdit={!!d?.can.config} />}
      {part === "certification" && <CertificationTab canEdit={!!d?.can.config} onChanged={info.reload} />}
    </>
  );
}
// ================================================================ Connection
function ConnectionTab({ info }: { info: ReturnType<typeof useLoad<any>> }) {
  const { data, error, reload } = info;
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [f, setF] = useState<any>(null);
  const [tokenEnv, setTokenEnv] = useState<"certification" | "production">("certification");
  const [authToken, setAuthToken] = useState("");
  const [test, setTest] = useState<any>(null);
  if (!data) return <Loading error={error} />;
  const c = data.connection;
  const v = f ?? { environment: c.environment === "production" ? "certification" : c.environment, method: c.method, timeoutSeconds: c.timeoutSeconds };
  const edit = data.can.config && c.environment !== "production";
  const tok = (e: string) => data.tokens[e];
  const exchange = async () => {
    const r = await run("token", () => api<any>("POST", "/shift4/access-token", { environment: tokenEnv, authToken }), (x: any) => `Access Token received for ${ENV_LABEL[x.environment]}`);
    setAuthToken(""); // the Auth Token is never kept, here or on the server
    if (r) reload();
  };
  return (
    <>
      <Panel title="Connection" sub="Only Shift4's own hosts can be called; no payment gateway address can be typed."
        actions={edit && <button className="btn primary" disabled={!f || busy === "save"} onClick={async () => { if (await run("save", () => api("PUT", "/shift4/connection", { ...v, timeoutSeconds: Number(v.timeoutSeconds) }), "Saved")) { setF(null); reload(); } }}>Save</button>}>
        <div className="form-section">
          <div className="shr-grid">
            <Field label="Environment" hint={v.environment === "mock" ? "Fake Shift4 inside OnePMS. Can't reach any real Shift4 host." : "Shift4's certification host only."}>
              <select value={c.environment === "production" ? "production" : v.environment} disabled={!edit} onChange={(e) => setF({ ...v, environment: e.target.value })}>
                <option value="mock">MOCK</option><option value="certification">CERTIFICATION</option>
                <option value="production" disabled>PRODUCTION (Certification tab → Activate)</option>
              </select>
            </Field>
            <Field label="Integration method" hint="Commerce Engine For Cloud reads cards on the hotel's terminals through Shift4's cloud.">
              <select value={v.method} disabled={!edit} onChange={(e) => setF({ ...v, method: e.target.value })}>
                {data.methods.map((m: string) => <option key={m} value={m} disabled={!data.availableMethods.includes(m)}>{METHOD_LABEL[m] ?? m}</option>)}
              </select>
            </Field>
            <Field label="Wait for Shift4 (seconds)" hint="After this, OnePMS asks Shift4 about the invoice. It never charges again.">
              <input type="number" min={10} max={180} value={v.timeoutSeconds} disabled={!edit} onChange={(e) => setF({ ...v, timeoutSeconds: e.target.value })} />
            </Field>
            <Field label="Client GUID" hint="Set on the server by the OnePMS administrator (never shown here).">
              <div className="plain-value">{data.clientGuidConfigured ? <span className="pill green">Configured</span> : <span className="pill orange">Not configured (TODO: Shift4 API Analyst)</span>}</div>
            </Field>
            <Field label="Test API" wide><div className="plain-value mono">{data.urls.certification}</div></Field>
            <Field label="Production API" wide><div className="plain-value mono">{data.urls.production}</div></Field>
          </div>
        </div>
      </Panel>

      <Panel title="Merchant account" sub="Access Tokens are stored encrypted and never shown. The Auth Token is used once and discarded.">
        <SmartTable id="settingsshift4-4"><table className="data-table compact">
          <thead><tr><th>Environment</th><th>Merchant Access Token</th><th>Since</th><th /></tr></thead>
          <tbody>{(["mock", "certification", "production"] as const).map((e) => (
            <tr key={e}><td>{ENV_LABEL[e]}</td>
              <td>{tok(e).configured ? <><span className="pill green">Configured</span> <small className="muted mono">{tok(e).hint}</small></> : <span className="pill">Not configured</span>}</td>
              <td>{when(tok(e).obtainedAt)}</td>
              <td>{tok(e).configured && data.can.config && !(e === "production" && c.environment === "production") && <button className="btn sm" onClick={async () => {
                const reason = await dialog.ask({ title: `Disconnect the ${ENV_LABEL[e]} merchant?`, message: "Card payments through Shift4 stop until you reauthorize with a new Auth Token.", ok: "Disconnect", danger: true, input: { label: "Reason" } });
                if (reason && (await run("disc", () => api("POST", "/shift4/disconnect", { environment: e, reason }), "Disconnected"))) reload();
              }}><Unplug size={14} /> Disconnect</button>}</td></tr>
          ))}</tbody>
        </table></SmartTable>
        {data.can.config && <div className="form-section">
          <h3>Enter Auth Token → Exchange Access Token</h3>
          <div className="shr-grid">
            <Field label="Auth Token" hint="Certification: from the API Analyst. Production: from the hotel's Lighthouse Transaction Manager administrator.">
              <input type="password" autoComplete="off" value={authToken} onChange={(e) => setAuthToken(e.target.value)} />
            </Field>
            <Field label="For">
              <select value={tokenEnv} onChange={(e) => setTokenEnv(e.target.value as any)}><option value="certification">CERTIFICATION merchant</option><option value="production">PRODUCTION merchant</option></select>
            </Field>
          </div>
          <div className="action-row" style={{ marginTop: 12, flexWrap: "wrap" }}>
            <button className="btn primary" disabled={authToken.trim().length < 8 || !!busy || !data.clientGuidConfigured} onClick={exchange}><KeyRound size={16} /> {tok(tokenEnv).configured ? "Reauthorize" : "Exchange Access Token"}</button>
            <button className="btn" disabled={!!busy} onClick={async () => setTest(await run("test", () => api<any>("POST", "/shift4/test-connection")))}><Plug size={16} /> {busy === "test" ? "Testing…" : "Test Connection"}</button>
          </div>
          {!data.clientGuidConfigured && <p className="hint">Exchange is disabled until the Client GUID is configured on the server.</p>}
          {test && <div className={test.ok ? "info-box" : "form-error"} style={{ marginTop: 12 }}>{test.message}</div>}
        </div>}
      </Panel>
      {(data.needsReconciliation > 0 || data.openErrors > 0) && <div className="info-box warn-box">{data.needsReconciliation} payment(s) need reconciliation · {data.openErrors} open error(s). See the Errors tab.</div>}
    </>
  );
}

// ================================================================ Devices
function DevicesTab({ canEdit }: { canEdit: boolean }) {
  const list = useLoad<any[]>("/shift4/devices");
  const stations = useLoad<any>("/stations");
  const { busy, run } = useRun();
  const [f, setF] = useState<any>(null);
  if (!list.data || !stations.data) return <Loading error={list.error ?? stations.error} />;
  const save = async () => {
    const body = { terminalId: f.terminalId, name: f.name, location: f.location || null, stationId: f.stationId || null, environment: f.environment, enabled: f.enabled };
    if (await run("save", () => api(f.id ? "PUT" : "POST", f.id ? `/shift4/devices/${f.id}` : "/shift4/devices", body), "Device saved")) { setF(null); list.reload(); }
  };
  return (
    <Panel title="Commerce Engine terminals" sub="Entered by hand from what Shift4 gives you. TODO(SHIFT4-DOCS): Shift4's device discovery / provisioning isn't documented yet."
      actions={canEdit && <button className="btn primary sm" onClick={() => setF({ terminalId: "", name: "", location: "", stationId: "", environment: "certification", enabled: true })}><Plus size={16} /> Add terminal</button>}>
      {!list.data.length ? <div className="empty-note">No Shift4 terminals yet. In MOCK a fake terminal is used automatically.</div> : (
        <SmartTable id="settingsshift4-5"><table className="data-table compact">
          <thead><tr><th>Name</th><th>Shift4 terminal ID</th><th>Station</th><th>Location</th><th>Environment</th><th>Status</th><th>Last seen</th><th>Enabled</th><th /></tr></thead>
          <tbody>{list.data.map((d) => (
            <tr key={d.id}><td>{d.name} {d.isTest && <TestBadge>Test</TestBadge>}</td><td className="mono">{d.terminalId}</td><td>{d.stationName ?? "—"}</td><td>{d.location ?? ""}</td>
              <td>{ENV_LABEL[d.environment]}</td><td>{d.status}</td><td>{when(d.lastSeenAt)}</td><td>{d.enabled ? "Yes" : "No"}</td>
              <td>{canEdit && <button className="btn sm" onClick={() => setF({ ...d, location: d.location ?? "", stationId: d.stationId ?? "" })}>Edit</button>}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
      <Sheet open={!!f} onClose={() => setF(null)}>{f && <div className="sheet-form">
        <h2>{f.id ? "Edit terminal" : "Add terminal"}</h2>
        <div className="shr-grid">
          <Field label="Shift4 terminal ID" hint="Exactly as Shift4 gives it. Never invented."><input value={f.terminalId} onChange={(e) => setF({ ...f, terminalId: e.target.value })} /></Field>
          <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Front desk 1" /></Field>
          <Field label="Front desk station"><select value={f.stationId} onChange={(e) => setF({ ...f, stationId: e.target.value })}><option value="">—</option>{stations.data.stations.map((st: any) => <option key={st.id} value={st.id}>{st.name}</option>)}</select></Field>
          <Field label="Location"><input value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} /></Field>
          <Field label="Environment"><select value={f.environment} onChange={(e) => setF({ ...f, environment: e.target.value })}><option value="certification">CERTIFICATION</option><option value="production">PRODUCTION</option><option value="mock">MOCK</option></select></Field>
          <Field label="Enabled"><select value={f.enabled ? "1" : "0"} onChange={(e) => setF({ ...f, enabled: e.target.value === "1" })}><option value="1">Yes</option><option value="0">No</option></select></Field>
        </div>
        <div className="action-row" style={{ marginTop: 12 }}><button className="btn primary" disabled={busy === "save" || !f.terminalId || !f.name} onClick={save}>Save</button><button className="btn" onClick={() => setF(null)}>Cancel</button></div>
      </div>}</Sheet>
    </Panel>
  );
}

// ================================================================ Payments
function PaymentsTab() {
  const { can } = useMe();
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [q, setQ] = useState({ q: "", last4: "", status: "", from: "", to: "", amount: "", tests: false });
  const qs = new URLSearchParams(Object.entries({ ...q, tests: q.tests ? "1" : "0" }).filter(([, x]) => x !== "")).toString();
  const list = useLoad<any[]>(`/shift4/transactions?${qs}`);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setQ({ ...q, [k]: e.target.value });
  return (
    <Panel title="Shift4 transactions" sub="Payments are taken from the folio (Post Payment, Authorize Card, Increase authorization, Refund, Void). Here: search, check unknown results, void partial approvals.">
      <div className="form-section filter-grid">
        <input placeholder="Invoice, folio, reservation or guest" value={q.q} onChange={set("q")} />
        <input placeholder="Last 4" value={q.last4} onChange={set("last4")} maxLength={4} />
        <select value={q.status} onChange={set("status")}><option value="">All statuses</option><option value="approved">Approved</option><option value="declined">Declined</option><option value="error">Error</option><option value="unknown">Unknown</option><option value="partial">Partial</option><option value="reconcile">Needs reconciliation</option></select>
        <input type="date" value={q.from} onChange={set("from")} aria-label="From" /><input type="date" value={q.to} onChange={set("to")} aria-label="To" />
        <input type="number" step="0.01" placeholder="Amount" value={q.amount} onChange={set("amount")} />
        <label className="check"><input type="checkbox" checked={q.tests} onChange={(e) => setQ({ ...q, tests: e.target.checked })} /> Include tests</label>
      </div>
      {!list.data ? <Loading error={list.error} /> : !list.data.length ? <div className="empty-note">No transactions.</div> : (
        <SmartTable id="settingsshift4-6"><table className="data-table compact">
          <thead><tr><th>Time</th><th>Operation</th><th>Invoice</th><th className="num">Amount</th><th>Card</th><th>Status</th><th>Reservation / folio</th><th>Guest</th><th>Employee</th><th>Env.</th><th /></tr></thead>
          <tbody>{list.data.map((t) => (
            <tr key={t.id}>
              <td>{when(t.createdAt)}</td><td>{t.operation}{t.isTest && <span className="test-badge">Test</span>}</td>
              <td className="mono">{t.invoice ?? ""}{t.parentInvoice && t.parentInvoice !== t.invoice ? <small className="muted"> ← {t.parentInvoice}</small> : null}</td>
              <td className="num">{t.amountCents != null ? dollars(t.amountCents) : ""}{t.approvedCents != null && t.approvedCents !== t.amountCents ? <small className="muted"> ({dollars(t.approvedCents)} approved)</small> : null}</td>
              <td>{t.cardBrand ?? ""} {t.cardLast4 ? `••${t.cardLast4}` : ""}</td>
              <td>{pill(TXN, t.status)}{t.needsReconciliation && !t.reconciledAt && <span className="pill orange" style={{ marginLeft: 4 }}>Reconcile</span>}<small className="muted" style={{ display: "block" }}>{t.responseCode} {t.responseText}</small></td>
              <td>{t.reservationId ? <a href={`#/reservations/${t.reservationId}`}>{t.confirmationNumber ?? "Open"}</a> : ""}{t.folioNumber ? <small className="muted"> · {t.folioNumber}</small> : null}</td>
              <td>{t.guest ?? ""}</td><td>{t.employee ?? ""}</td><td>{ENV_LABEL[t.environment]}</td>
              <td><span className="action-row">
                {t.needsReconciliation && !t.reconciledAt && can("shift4.reconcile") && <button className="btn sm" disabled={busy === t.id} onClick={() => run(t.id, () => api<any>("POST", `/shift4/transactions/${t.id}/reconcile`), (r: any) => r.resolved ? `Shift4 says: ${r.result}` : r.message).then(list.reload)}><RefreshCw size={14} /> Check with Shift4</button>}
                {(t.status === "partial" || (t.status === "approved" && !t.paymentTransactionId)) && can("shift4.reconcile") && <button className="btn sm" onClick={async () => {
                  const reason = await dialog.ask({ title: `Void invoice ${t.invoice}?`, message: "The hold or charge is cancelled at Shift4.", ok: "Void", danger: true, input: { label: "Reason" } });
                  if (reason) run("v" + t.id, () => api<any>("POST", `/shift4/transactions/${t.id}/void`, { reason }), (r: any) => `Void: ${r.status}`).then(list.reload);
                }}>Void</button>}
                <a className="btn sm" href={`#/settings/shift4/activity?c=${t.correlationId}`}>Log</a>
              </span></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </Panel>
  );
}

// ================================================================ Activity
function ActivityTab() {
  const { can } = useMe();
  const corr = new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("c");
  const [tests, setTests] = useState(false);
  const list = useLoad<any[]>(`/shift4/activity?tests=${tests || corr ? 1 : 0}${corr ? `&correlationId=${corr}` : ""}`);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Panel title="Activity" sub="Every call to Shift4 (or the fake Shift4). Tokens, card numbers and CVV never appear."
      actions={<label className="check"><input type="checkbox" checked={tests} onChange={(e) => setTests(e.target.checked)} /> Include tests</label>}>
      {corr && <p className="hint" style={{ margin: "0 20px 8px" }}>Showing one operation ({corr.slice(0, 8)}…). <a href="#/settings/shift4/activity">Show all</a></p>}
      {!list.data ? <Loading error={list.error} /> : !list.data.length ? <div className="empty-note">No activity yet.</div> : (
        <SmartTable id="settingsshift4-7"><table className="data-table compact">
          <thead><tr><th>Time</th><th>Who</th><th>Operation</th><th>Env.</th><th>Endpoint</th><th>Invoice</th><th>Reservation</th><th className="num">Amount</th><th>HTTP</th><th>Result</th><th className="num">ms</th><th>Correlation</th><th /></tr></thead>
          <tbody>{list.data.map((a) => (
            <tr key={a.id}><td>{when(a.createdAt)}</td><td>{a.actor}</td><td>{a.operation}{a.isTest && <span className="test-badge">Test</span>}</td><td>{ENV_LABEL[a.environment]}</td>
              <td className="mono">{a.method} {a.path}</td><td className="mono">{a.invoice ?? ""}</td><td>{a.reservationId ? <a href={`#/reservations/${a.reservationId}`}>{a.confirmationNumber}</a> : ""}</td>
              <td className="num">{a.amountCents != null ? dollars(a.amountCents) : ""}</td><td>{a.httpStatus ?? "—"}</td><td>{a.result}</td><td className="num">{a.durationMs}</td>
              <td className="mono" title={a.correlationId}>{a.correlationId.slice(0, 8)}</td>
              <td>{can("shift4.logs") && <button className="btn sm" onClick={() => setOpen(a.id)}><FileCode size={14} /> View</button>}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
      <Sheet open={!!open} wide onClose={() => setOpen(null)}>{open && <ActivityDetail id={open} />}</Sheet>
    </Panel>
  );
}
function ActivityDetail({ id }: { id: string }) {
  const { data, error } = useLoad<any>(`/shift4/activity/${id}`);
  if (!data) return <Loading error={error} />;
  return <div className="sheet-form"><h2>{data.operation} · {data.result}</h2><p className="muted">Sanitized: tokens masked, card numbers cut to the last 4, CVV/track/PIN removed.</p>
    <h3>Sanitized request</h3><Json v={data.requestSanitized} /><h3>Sanitized response</h3><Json v={data.responseSanitized} /></div>;
}

// ================================================================ Errors
const KIND: Record<string, string> = {
  auth_failure: "Authentication failure", token_revoked: "Access Token revoked/expired", declined: "Declined", invalid_request: "Invalid request", timeout: "Timeout",
  device_unavailable: "Device unavailable / offline", communication: "Communication failure", http_4xx: "HTTP 4xx", http_5xx: "HTTP 5xx", unknown_result: "Unknown / incomplete result",
  duplicate_prevented: "Duplicate prevented", webhook_rejected: "Webhook rejected (not a Shift4 event)", webhook_verify_failed: "Webhook couldn't be verified yet", rate_limited: "Rate limited (HTTP 429)", blocked: "Blocked by OnePMS safety rule", refund_failed: "Refund failed", capture_failed: "Capture failed", incremental_failed: "Incremental authorization failed", partial_approval: "Partial approval", tls: "Certificate (TLS) problem",
};
function ErrorsTab() {
  const { can } = useMe();
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [show, setShow] = useState<"open" | "all">("open");
  const [tests, setTests] = useState(false);
  const list = useLoad<any[]>(`/shift4/errors?show=${show}&tests=${tests ? 1 : 0}`);
  return (
    <Panel title="Errors" sub="Payments are never retried automatically. An UNKNOWN result is checked with Shift4 first; no new payment is taken on that folio until then."
      actions={<span className="action-row"><div className="seg" style={{ display: "inline-flex" }}><button className={show === "open" ? "active" : ""} onClick={() => setShow("open")}>Open</button><button className={show === "all" ? "active" : ""} onClick={() => setShow("all")}>All</button></div>
        <label className="check"><input type="checkbox" checked={tests} onChange={(e) => setTests(e.target.checked)} /> Tests</label></span>}>
      {!list.data ? <Loading error={list.error} /> : !list.data.length ? <div className="empty-note"><CheckCircle2 /> No {show === "open" ? "open " : ""}errors.</div> : (
        <SmartTable id="settingsshift4-8"><table className="data-table compact">
          <thead><tr><th>Time</th><th>Kind</th><th>Operation</th><th>Invoice</th><th className="num">Amount</th><th>Message</th><th /></tr></thead>
          <tbody>{list.data.map((e) => (
            <tr key={e.id}><td>{when(e.createdAt)}</td><td><b>{KIND[e.kind] ?? e.kind}</b>{e.isTest && <span className="test-badge">Test</span>}{e.environment === "sandbox" && <small className="muted" style={{ display: "block" }}>Developer Sandbox</small>}</td><td>{e.operation ?? ""}</td><td className="mono">{e.invoice ?? ""}</td>
              <td className="num">{e.amountCents != null ? dollars(e.amountCents) : e.sandboxAmountCents != null ? dollars(e.sandboxAmountCents) : ""}</td>
              <td className="wrap" style={{ maxWidth: 380 }}>{e.message}{e.resolvedAt && <small style={{ display: "block" }}><span className="pill">Resolved</span> {e.resolution}</small>}</td>
              <td>{!e.resolvedAt && <span className="action-row">
                {e.needsReconciliation && e.transactionId && can("shift4.reconcile") && <button className="btn sm" disabled={busy === e.id} onClick={() => run(e.id, () => api<any>("POST", `/shift4/transactions/${e.transactionId}/reconcile`), (r: any) => r.resolved ? `Shift4 says: ${r.result}` : r.message).then(list.reload)}><RefreshCw size={14} /> Check with Shift4</button>}
                {e.sandboxNeedsReconciliation && e.sandboxTransactionId && can("shift4.reconcile") && <button className="btn sm" disabled={busy === e.id} onClick={() => run(e.id, () => api<any>("POST", `/shift4/sandbox/transactions/${e.sandboxTransactionId}/check`), (r: any) => r.message).then(list.reload)}><RefreshCw size={14} /> Check with Shift4</button>}
                {can("shift4.reconcile") && !e.needsReconciliation && !e.sandboxNeedsReconciliation && <button className="btn sm" onClick={async () => {
                  const note = await dialog.ask({ title: "Mark as resolved?", message: "Say what was done. It stays in the history.", ok: "Resolve", input: { label: "What was done", multiline: true } });
                  if (note) run("r" + e.id, () => api("POST", `/shift4/errors/${e.id}/resolve`, { note }), "Resolved").then(list.reload);
                }}>Resolve</button>}
              </span>}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </Panel>
  );
}

// ================================================================ Test Center
function PmsTestsTab({ canRun }: { canRun: boolean }) {
  const { data, error, reload } = useLoad<any>("/shift4/tests");
  const { busy, run } = useRun();
  const [detail, setDetail] = useState<string | null>(null);
  if (!data) return <Loading error={error} />;
  const sections = [...new Set(data.results.map((r: any) => r.section))] as string[];
  const mockOk = data.environment === "mock", certOk = data.environment === "certification";
  const one = (key: string, mode: "mock" | "certification") => run(key + mode, () => api<any>("POST", `/shift4/tests/${key}/run`, { mode }), (r: any) => `${key}: ${r.result.toUpperCase()}`).then(reload);
  const all = (mode: "mock" | "certification") => run("all" + mode, () => api<any>("POST", "/shift4/tests/run-all", { mode }), (r: any) => `${r.passed} passed · ${r.failed} failed · ${r.blocked} blocked`).then(reload);
  return (
    <>
      <div className="warn-box" style={{ marginBottom: 14 }}><ShieldCheck size={14} /> {data.disclaimer}</div>
      <Panel title="Test Center" sub="MOCK runs against the fake Shift4 (never a real host) and checks the database after each test. CERTIFICATION runs only against api.shift4test.com."
        actions={canRun && <span className="action-row">
          <button className="btn primary" disabled={!mockOk || !!busy} title={mockOk ? "" : "Switch the connection to MOCK"} onClick={() => all("mock")}><Play size={16} /> {busy === "allmock" ? "Running…" : "Run all MOCK"}</button>
          <button className="btn" disabled={!certOk || !!busy} title={certOk ? "" : "Switch the connection to CERTIFICATION"} onClick={() => all("certification")}><Play size={16} /> {busy === "allcertification" ? "Running…" : "Run all CERTIFICATION"}</button>
        </span>}>
        {sections.map((sec) => (
          <div key={sec}>
            <div className="admin-group" style={{ margin: "12px 20px 6px" }}>{sec}</div>
            <SmartTable id="settingsshift4-9"><table className="data-table compact">
              <thead><tr><th>Test</th><th>MOCK</th><th>CERTIFICATION</th><th /></tr></thead>
              <tbody>{data.results.filter((r: any) => r.section === sec).map((r: any) => (
                <tr key={r.key}>
                  <td>{r.label}{r.device && <small className="muted"> · device</small>}</td>
                  <td>{r.mockAvailable ? pill(RESULT, r.mock.result) : pill(RESULT, "blocked")} <small className="muted">{when(r.mock.at)}</small></td>
                  <td>{r.certification === "blocked" && r.cert.result === "not_run" ? <span title={r.blockedWhy}>{pill(RESULT, "blocked")} <small className="muted">{r.blockedWhy}</small></span> : <>{pill(RESULT, r.cert.result)} <small className="muted">{when(r.cert.at)}</small></>}</td>
                  <td><span className="action-row">
                    {canRun && r.mockAvailable && <button className="btn sm" disabled={!mockOk || !!busy} onClick={() => one(r.key, "mock")}>Run MOCK</button>}
                    {canRun && r.certification === "runnable" && <button className="btn sm" disabled={!certOk || !!busy} onClick={() => one(r.key, "certification")}>Run CERT</button>}
                    {(r.mock.id || r.cert.id) && <button className="btn sm" onClick={() => setDetail(r.cert.id ?? r.mock.id)}>Details</button>}
                  </span></td>
                </tr>
              ))}</tbody>
            </table></SmartTable>
          </div>
        ))}
      </Panel>
      <Sheet open={!!detail} wide onClose={() => setDetail(null)}>{detail && <RunDetail id={detail} />}</Sheet>
    </>
  );
}
/** One test result: when, how long, where, what was checked, and links to the request, response, log, reservation, folio and transaction. */
function RunDetail({ id, label }: { id: string; label?: string }) {
  const { data, error } = useLoad<any>(`/shift4/tests/runs/${id}`);
  const [show, setShow] = useState<"" | "req" | "res">("");
  if (!data) return <Loading error={error} />;
  const checks = data.details?.checks ?? [];
  const ref = data.details?.shift4Id ?? data.activity.find((a: any) => a.invoice)?.invoice ?? null;
  return (
    <div className="sheet-form">
      <h2>{label ?? data.testKey} {pill(RESULT, data.result)}</h2>
      <div className="shr-grid">
        <Field label="Time"><div className="plain-value">{when(data.createdAt)}</div></Field>
        <Field label="Duration"><div className="plain-value">{data.durationMs != null ? `${data.durationMs} ms` : "—"}</div></Field>
        <Field label="Environment"><div className="plain-value">{ENV_LABEL[data.mode] ?? data.mode.toUpperCase()}</div></Field>
        <Field label="Correlation ID"><div className="plain-value mono">{data.correlationId ?? "—"}</div></Field>
        <Field label="Shift4 transaction / invoice ID"><div className="plain-value mono">{ref ?? "—"}</div></Field>
      </div>
      {data.details?.blocked && <div className="info-box warn-box">{data.details.blocked}</div>}
      {checks.length > 0 && <><h3>Checks (database verification)</h3><ul className="plain-list">{checks.map((c: any, i: number) => <li key={i}>{c.ok ? "✅" : "❌"} {c.name}{c.detail ? <small className="muted"> ({c.detail})</small> : null}</li>)}</ul></>}
      <div className="action-row" style={{ flexWrap: "wrap", margin: "12px 0" }}>
        <button className="btn sm" disabled={!data.activity.length} onClick={() => setShow(show === "req" ? "" : "req")}>View Request</button>
        <button className="btn sm" disabled={!data.activity.length} onClick={() => setShow(show === "res" ? "" : "res")}>View Response</button>
        {data.correlationId && <a className="btn sm" href={`#/settings/shift4/activity?c=${data.correlationId}`}>View Integration Log</a>}
        {data.reservationId && <a className="btn sm" href={`#/reservations/${data.reservationId}`}>Open Reservation</a>}
        {data.reservationId && data.folioId && <a className="btn sm" href={`#/reservations/${data.reservationId}?panel=folio`}>Open Folio</a>}
        {(data.shift4TransactionId || data.details?.sandboxTransactionId) && <a className="btn sm" href="#/settings/shift4/transactions">Open Transaction</a>}
      </div>
      {show && data.activity.map((a: any) => <div key={a.id}><h3>{a.operation} · {a.result} · {a.durationMs ?? 0} ms</h3><b>Sanitized {show === "req" ? "request" : "response"}</b><Json v={show === "req" ? a.requestSanitized : a.responseSanitized} /></div>)}
    </div>
  );
}

// ================================================================ Certification
const STATUS_LABEL: Record<string, string> = {
  not_started: "NOT STARTED", development: "DEVELOPMENT", ready: "READY FOR CERTIFICATION", in_progress: "CERTIFICATION IN PROGRESS", changes_required: "CHANGES REQUIRED", approved: "APPROVED", production_enabled: "PRODUCTION ENABLED",
};
function CertificationTab({ canEdit, onChanged }: { canEdit: boolean; onChanged: () => void }) {
  const { data, error, reload } = useLoad<any>("/shift4/certification");
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [f, setF] = useState<any>(null);
  const [script, setScript] = useState("");
  if (!data) return <Loading error={error} />;
  const st = data.status;
  const v = f ?? { status: st.status, analystName: st.analystName ?? "", caseRef: st.caseRef ?? "", scriptReceived: st.scriptReceived, startDate: st.startDate ?? "", approvalDate: st.approvalDate ?? "", approvedBy: st.approvedBy ?? "", notes: st.notes ?? "",
    checklist: Object.fromEntries(data.checklist.map((c: any) => [c.key, !!c.done])) };
  const locked = st.status === "production_enabled" || !canEdit;
  const save = async () => {
    const body = { ...v, analystName: v.analystName || null, caseRef: v.caseRef || null, startDate: v.startDate || null, approvalDate: v.approvalDate || null, approvedBy: v.approvedBy || null, notes: v.notes || null };
    if (await run("save", () => api("PUT", "/shift4/certification", body), "Certification record saved")) { setF(null); reload(); onChanged(); }
  };
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...v, [k]: e.target.value });
  return (
    <>
      <div className="warn-box" style={{ marginBottom: 14 }}><ShieldCheck size={14} /> {data.disclaimer}</div>
      <Panel title="Certification record" sub="Kept by the Owner from what Shift4 says. OnePMS never marks itself certified."
        actions={!locked && <button className="btn primary" disabled={!f || busy === "save"} onClick={save}>Save</button>}>
        <div className="form-section">
          <div className="shr-grid">
            <Field label="Status"><select value={v.status} disabled={locked} onChange={set("status")}>{data.statuses.map((s2: string) => <option key={s2} value={s2} disabled={s2 === "production_enabled"}>{STATUS_LABEL[s2]}</option>)}</select></Field>
            <Field label="Client GUID"><div className="plain-value">{data.clientGuidConfigured ? <span className="pill green">Configured</span> : <span className="pill orange">Missing</span>}</div></Field>
            <Field label="Shift4 API Analyst"><input value={v.analystName} disabled={locked} onChange={set("analystName")} /></Field>
            <Field label="Shift4 case / reference #"><input value={v.caseRef} disabled={locked} onChange={set("caseRef")} /></Field>
            <Field label="Certification script received"><select value={v.scriptReceived ? "1" : "0"} disabled={locked} onChange={(e) => setF({ ...v, scriptReceived: e.target.value === "1" })}><option value="0">No</option><option value="1">Yes</option></select></Field>
            <Field label="Certification start date"><input type="date" value={v.startDate} disabled={locked} onChange={set("startDate")} /></Field>
            <Field label="Certification approval date"><input type="date" value={v.approvalDate} disabled={locked} onChange={set("approvalDate")} /></Field>
            <Field label="Approved by"><input value={v.approvedBy} disabled={locked} onChange={set("approvedBy")} /></Field>
            <Field label="Notes" wide><textarea rows={3} value={v.notes} disabled={locked} onChange={set("notes")} /></Field>
          </div>
          <h3 style={{ marginTop: 16 }}>Checklist</h3>
          <div className="checklist-grid">{data.checklist.map((c: any) => (
            <label key={c.key} className="check"><input type="checkbox" disabled={locked} checked={!!v.checklist[c.key]} onChange={(e) => setF({ ...v, checklist: { ...v.checklist, [c.key]: e.target.checked } })} /> {c.label}{c.done && c.by ? <small className="muted"> · {c.by}</small> : null}</label>
          ))}</div>
        </div>
      </Panel>

      <Panel title="Official test script" sub="From the assigned Shift4 API Analyst. Results are recorded by hand with evidence, as run with Shift4.">
        {canEdit && <div className="form-section">
          <Field label="Import items (one per line: REF | Section | Description, or JSON)" wide>
            <textarea rows={4} value={script} onChange={(e) => setScript(e.target.value)} placeholder={"L-001 | Authentication | Access token exchange\nL-002 | Device | EMV sale on the certification terminal"} />
          </Field>
          <button className="btn" disabled={!script.trim() || !!busy} onClick={async () => { if (await run("imp", () => api<any>("POST", "/shift4/certification/script", { text: script }), (r: any) => `${r.imported} item(s) imported`)) { setScript(""); reload(); } }}>Import</button>
        </div>}
        {!data.tests.script.length ? <div className="empty-note">No official script imported yet.</div> : (
          <SmartTable id="settingsshift4-10"><table className="data-table compact">
            <thead><tr><th>Ref</th><th>Section</th><th>Item</th><th>Result</th><th>Evidence</th><th /></tr></thead>
            <tbody>{data.tests.script.map((t: any) => (
              <tr key={t.key}><td className="mono">{t.ref}</td><td>{t.section}{t.requiresDevice && <small className="muted"> · device</small>}</td><td className="wrap">{t.description}</td>
                <td>{pill(RESULT, t.manual.result)}</td><td className="wrap">{t.evidence ?? ""}</td>
                <td>{canEdit && !locked && <button className="btn sm" onClick={async () => {
                  const result = await dialog.ask({ title: `Record ${t.ref}`, message: "Type passed, failed or blocked.", ok: "Next", input: { label: "Result", placeholder: "passed" } });
                  if (!result) return;
                  const evidence = await dialog.ask({ title: `Evidence for ${t.ref}`, message: "e.g. invoice number, Shift4 reference, screenshot name.", ok: "Record", input: { label: "Evidence", multiline: true } });
                  if (evidence) run("rec" + t.key, () => api("POST", `/shift4/certification/tests/${encodeURIComponent(t.key)}/record`, { result: result.trim().toLowerCase(), evidence }), "Recorded").then(reload);
                }}>Record</button>}</td></tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </Panel>

      <Panel title="Production" sub="Needs every item below, the Owner, and the typed confirmation.">
        <div className="form-section">
          {data.readiness.ready ? <div className="info-box"><CheckCircle2 size={16} /> Everything required is in place.</div>
            : <div className="info-box warn-box"><b>Production is blocked:</b><ul className="plain-list">{data.readiness.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul></div>}
          <div className="action-row" style={{ marginTop: 12 }}>
            {st.status !== "production_enabled" && canEdit && <button className="btn danger" disabled={!data.readiness.ready || !!busy} onClick={async () => {
              const typed = await dialog.ask({ title: "Turn on Shift4 production?", message: "Real cards will be charged.", ok: "Activate production", danger: true, input: { label: `Type ${data.confirmText}`, placeholder: data.confirmText } });
              if (typed != null && (await run("act", () => api("POST", "/shift4/activate-production", { confirm: typed }), "Production enabled"))) { reload(); onChanged(); }
            }}>Activate production</button>}
            {st.status === "production_enabled" && canEdit && <button className="btn" onClick={async () => {
              const reason = await dialog.ask({ title: "Turn off production?", message: "Card payments go back to Shift4 certification.", ok: "Turn off", danger: true, input: { label: "Reason" } });
              if (reason && (await run("deact", () => api("POST", "/shift4/deactivate-production", { reason }), "Production turned off"))) { reload(); onChanged(); }
            }}>Turn off production</button>}
          </div>
        </div>
      </Panel>
    </>
  );
}
