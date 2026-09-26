import { useState, type FormEvent, type ReactNode } from "react";
import { api, dollars } from "../api";
import { Field, Loading, useMe, useToast } from "../ui";

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const BRANDS = [["VISA", "Visa"], ["MC", "Mastercard"], ["AMEX", "Amex"], ["DISC", "Discover"]];
const KIND_LABEL: Record<string, string> = { room: "Room", tax: "Tax", incidental: "Charge", payment: "Payment", refund: "Refund", reversal: "Reversal", adjustment: "Adjustment", fee: "Fee" };
const toCents = (v: string) => Math.round(Number(v) * 100);

type Dialog =
  | { kind: "charge" } | { kind: "pay" } | { kind: "authorize" } | { kind: "deposit" }
  | { kind: "refund"; payment: any } | { kind: "void"; payment: any } | { kind: "reverse"; entry: any };

/** Folio for one reservation: charges, payments, deposit and corrections. */
export function FolioPanel({ data, onChanged }: { data: any; onChanged: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading />;
  const open = data.folio.status === "open";

  const run = async (method: string, path: string, body: object, msg: string) => {
    setBusy(true);
    try { await api(method, path, body); toast(msg); setDialog(null); onChanged(); }
    catch (e: any) { toast(e.message, "error"); if (e.status === 504) onChanged(); }
    finally { setBusy(false); }
  };

  const dep = data.deposit;
  return (
    <div className="panel res-panel folio">
      <div className="panel-head">
        <div><h2>Folio {data.folio.folioNumber} {!open && <span className="pill">Closed</span>}</h2>
          <span>{data.processorMode === "simulate" ? "Cards: Shift4 SIMULATION, no real money moves" : `Cards: Shift4 ${data.processorMode}`}</span></div>
        <div className="action-row">
          {open && can("folio.post") && <button className="btn sm" onClick={() => setDialog({ kind: "charge" })}>＋ Post charge</button>}
          {open && can("payment.take") && <button className="btn sm primary" onClick={() => setDialog({ kind: "pay" })}>💳 Take payment</button>}
          {open && can("payment.take") && <button className="btn sm" onClick={() => setDialog({ kind: "authorize" })}>Authorize card</button>}
        </div>
      </div>

      <div className="folio-totals">
        <div><span>Charges</span><b>{dollars(data.chargesCents)}</b></div>
        <div><span>Payments & credits</span><b>{dollars(data.creditsCents)}</b></div>
        <div className={data.balanceCents > 0 ? "due" : data.balanceCents < 0 ? "credit" : "zero"}><span>{data.balanceCents < 0 ? "Credit" : "Balance due"}</span><b>{dollars(Math.abs(data.balanceCents))}</b></div>
        <div><span>Card authorized</span><b>{dollars(data.authorizedCents)}</b></div>
        <div>
          <span>Deposit ({dep.policy.replace(/_/g, " ")})</span>
          <b>{dep.heldCents > 0 ? `${dollars(dep.heldCents)} ${dep.authorizeOnly ? "authorized" : "held"} · ${dep.method === "card" ? dep.card : "cash"}` : dep.status === "not_collected" ? `${dollars(dep.requiredCents)} not collected (optional)` : dep.status.replace(/_/g, " ")}</b>
          {dep.heldCents <= 0 && dep.status === "not_collected" && ["confirmed", "checked_in"].includes(data.reservationStatus) && can("payment.take") &&
            <button className="btn sm" onClick={() => setDialog({ kind: "deposit" })}>Collect</button>}
          {dep.heldCents > 0 && data.reservationStatus !== "checked_in" && can("folio.refund") &&
            <button className="btn sm" disabled={busy} onClick={() => window.confirm(`Return ${dollars(dep.heldCents)} deposit?`) && run("POST", `/reservations/${data.folio.reservationId}/deposit/return`, { idempotencyKey: newKey() }, "Deposit returned")}>Return</button>}
        </div>
      </div>

      {dialog && (
        <div className="inline-form" style={{ margin: "0 16px 14px" }}>
          {dialog.kind === "charge" && <ChargeForm codes={data.chargeCodes} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/charges`, { ...b, idempotencyKey: newKey() }, "Charge posted")} />}
          {dialog.kind === "pay" && <PayForm balance={data.balanceCents} auths={data.authorizations} shiftOpen={data.myShiftOpen} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/payments`, { ...b, idempotencyKey: newKey() }, "Payment approved")} />}
          {dialog.kind === "authorize" && <CardForm title="Authorize card (hold, not a charge)" amountDefault={Math.max(data.balanceCents, 10000)} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/authorize`, { ...b, idempotencyKey: newKey() }, "Card authorized")} />}
          {dialog.kind === "deposit" && <DepositForm amount={dep.requiredCents} shiftOpen={data.myShiftOpen} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/reservations/${data.folio.reservationId}/deposit`, { ...b, idempotencyKey: newKey() }, "Deposit collected")} />}
          {dialog.kind === "refund" && <ReasonForm title={`Refund ${dialog.payment.method === "card" ? `${dialog.payment.cardBrand} ••${dialog.payment.cardLast4}` : dialog.payment.method}`}
            amountMax={dialog.payment.refundableCents} busy={busy} onCancel={() => setDialog(null)}
            onSave={(reason, amountCents) => run("POST", `/payments/${dialog.payment.id}/refund`, { reason, amountCents, idempotencyKey: newKey() }, "Refund approved")} />}
          {dialog.kind === "void" && <ReasonForm title={`Void ${dollars(dialog.payment.amountCents)} ${dialog.payment.cardBrand} ••${dialog.payment.cardLast4}`} busy={busy} onCancel={() => setDialog(null)}
            onSave={(reason) => run("POST", `/payments/${dialog.payment.id}/void`, { reason, idempotencyKey: newKey() }, "Payment voided")} />}
          {dialog.kind === "reverse" && <ReasonForm title={`Reverse ${dialog.entry.description} (${dollars(dialog.entry.amountCents)})`} busy={busy} onCancel={() => setDialog(null)}
            onSave={(reason) => run("POST", `/folio-entries/${dialog.entry.id}/reverse`, { reason }, "Reversed")} />}
        </div>
      )}

      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>Date</th><th>Code</th><th>Description</th><th style={{ textAlign: "right" }}>Charge</th><th style={{ textAlign: "right" }}>Credit</th><th>By</th><th></th></tr></thead>
        <tbody>
          {!data.entries.length && <tr><td colSpan={7} className="muted">Nothing posted yet. Room and tax post each night at Close day.</td></tr>}
          {data.entries.map((e: any) => (
            <tr key={e.id} className={e.isReversed ? "row-muted" : e.kind === "reversal" ? "row-rev" : ""}>
              <td>{e.businessDate}</td>
              <td><span className="pill">{KIND_LABEL[e.kind] ?? e.kind}</span> {e.transactionCode}</td>
              <td>{e.description}{e.isReversed && <small className="muted"> (reversed)</small>}</td>
              <td style={{ textAlign: "right" }}>{e.amountCents > 0 ? dollars(e.amountCents) : ""}</td>
              <td style={{ textAlign: "right" }}>{e.amountCents < 0 ? dollars(-e.amountCents) : ""}</td>
              <td><small className="muted">{e.postedBySystem === "night_audit" ? "Night audit" : e.by ?? ""}</small></td>
              <td>{open && can("folio.adjust") && !e.isReversed && !e.reversesEntryId && !["payment", "refund", "reversal"].includes(e.kind) &&
                <button className="btn sm" onClick={() => setDialog({ kind: "reverse", entry: e })}>Reverse</button>}</td>
            </tr>
          ))}
          <tr className="total-row"><td colSpan={3}>Balance</td><td colSpan={2} style={{ textAlign: "right" }}>{dollars(data.balanceCents)}</td><td colSpan={2}></td></tr>
        </tbody>
      </table></div>

      {data.payments.length > 0 && <>
        <h3 className="sheet-h" style={{ margin: "16px 16px 8px" }}>Payment history</h3>
        <div className="table-wrap"><table className="data-table compact">
          <thead><tr><th>Date</th><th>Type</th><th>For</th><th>Card / method</th><th style={{ textAlign: "right" }}>Amount</th><th>Status</th><th></th></tr></thead>
          <tbody>{data.payments.map((p: any) => (
            <tr key={p.id}>
              <td>{p.businessDate}</td><td>{p.type}</td><td>{p.purpose}</td>
              <td>{p.method === "card" ? `${p.cardBrand} ••${p.cardLast4}` : p.method}{p.authCode && <small className="muted"> auth {p.authCode}</small>}</td>
              <td style={{ textAlign: "right" }}>{dollars(p.amountCents)}</td>
              <td><span className={`pill ${p.status === "approved" ? "green" : p.status === "declined" ? "red" : "orange"}`}>{p.status}</span>{p.reason && <small className="muted"> {p.reason}</small>}</td>
              <td className="action-row">
                {open && p.purpose === "folio" && p.status === "approved" && p.refundableCents > 0 && can("folio.refund") && <button className="btn sm" onClick={() => setDialog({ kind: "refund", payment: p })}>Refund</button>}
                {p.method === "card" && p.status === "approved" && ["sale", "capture", "authorization"].includes(p.type) && p.businessDate === data.businessDate && can("payment.void") &&
                  (p.type === "authorization" || p.refundableCents === p.amountCents) && (p.purpose === "folio") &&
                  <button className="btn sm" onClick={() => setDialog({ kind: "void", payment: p })}>Void</button>}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      </>}
    </div>
  );
}

// ---------------------------------------------------------------- Forms
function Row({ children }: { children: ReactNode }) { return <div className="form-grid cols-4">{children}</div>; }
function Buttons({ busy, label, onCancel }: { busy: boolean; label: string; onCancel: () => void }) {
  return <div className="action-row"><button className="btn primary" disabled={busy}>{busy ? "Working…" : label}</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>;
}

function ChargeForm({ codes, busy, onSave, onCancel }: { codes: any[]; busy: boolean; onSave: (b: object) => void; onCancel: () => void }) {
  const [code, setCode] = useState(codes[0]?.code ?? "");
  const [amount, setAmount] = useState("");
  const [desc, setDesc] = useState("");
  return (
    <form className="sheet-form" onSubmit={(e: FormEvent) => { e.preventDefault(); onSave({ code, amountCents: toCents(amount), description: desc || undefined }); }}>
      <b>Post a charge</b>
      <Row>
        <Field label="Charge"><select value={code} onChange={(e) => { setCode(e.target.value); const c = codes.find((x) => x.code === e.target.value); if (c?.defaultAmountCents) setAmount((c.defaultAmountCents / 100).toFixed(2)); }}>
          {codes.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select></Field>
        <Field label="Amount (USD)"><input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required autoFocus /></Field>
        <Field label="Description (optional)" wide><input value={desc} onChange={(e) => setDesc(e.target.value)} /></Field>
      </Row>
      <Buttons busy={busy} label="Post charge" onCancel={onCancel} />
    </form>
  );
}

function CardFields({ brand, setBrand, last4, setLast4 }: { brand: string; setBrand: (v: string) => void; last4: string; setLast4: (v: string) => void }) {
  return <>
    <Field label="Card"><select value={brand} onChange={(e) => setBrand(e.target.value)}>{BRANDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
    <Field label="Last 4 digits" hint="Simulator: 0002 declines, 0119 no answer"><input value={last4} inputMode="numeric" maxLength={4} pattern="\d{4}" required
      onChange={(e) => setLast4(e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder="4242" /></Field>
  </>;
}

export function PayForm({ balance, auths, shiftOpen, busy, onSave, onCancel, title = "Take payment", label }: {
  balance: number; auths: any[]; shiftOpen: boolean; busy: boolean; onSave: (b: object) => void; onCancel: () => void; title?: string; label?: string;
}) {
  const [method, setMethod] = useState<"card" | "cash" | "check">("card");
  const [amount, setAmount] = useState(balance > 0 ? (balance / 100).toFixed(2) : "");
  const [brand, setBrand] = useState("VISA");
  const [last4, setLast4] = useState("");
  const [authId, setAuthId] = useState("");
  const [checkNo, setCheckNo] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const amountCents = toCents(amount);
    if (method === "card") onSave(authId ? { method, amountCents, useAuthorizationId: authId, cardBrand: auths.find((a) => a.id === authId)?.cardBrand ?? brand, cardLast4: auths.find((a) => a.id === authId)?.cardLast4 ?? last4 } : { method, amountCents, cardBrand: brand, cardLast4: last4 });
    else if (method === "cash") onSave({ method, amountCents });
    else onSave({ method, amountCents, checkNumber: checkNo || undefined });
  };
  return (
    <form className="sheet-form" onSubmit={submit}>
      <b>{title}</b>
      <div className="seg" style={{ gridTemplateColumns: "repeat(3, 1fr)", maxWidth: 360 }}>
        {(["card", "cash", "check"] as const).map((m) => <button type="button" key={m} className={method === m ? "active" : ""} onClick={() => setMethod(m)}>{m[0]!.toUpperCase() + m.slice(1)}</button>)}
      </div>
      {method === "cash" && !shiftOpen && <div className="form-error">Open your cash drawer first (Folios & Payments page).</div>}
      <Row>
        <Field label="Amount (USD)"><input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
        {method === "card" && auths.length > 0 && (
          <Field label="Use authorization"><select value={authId} onChange={(e) => setAuthId(e.target.value)}>
            <option value="">No, new charge</option>
            {auths.map((a) => <option key={a.id} value={a.id}>{a.cardBrand} ••{a.cardLast4} · {dollars(a.remainingCents)} open</option>)}
          </select></Field>
        )}
        {method === "card" && !authId && <CardFields brand={brand} setBrand={setBrand} last4={last4} setLast4={setLast4} />}
        {method === "check" && <Field label="Check #"><input value={checkNo} onChange={(e) => setCheckNo(e.target.value)} /></Field>}
      </Row>
      <Buttons busy={busy} label={label ?? (method === "card" ? "Charge card" : "Record payment")} onCancel={onCancel} />
    </form>
  );
}

function CardForm({ title, amountDefault, busy, onSave, onCancel }: { title: string; amountDefault: number; busy: boolean; onSave: (b: object) => void; onCancel: () => void }) {
  const [amount, setAmount] = useState((amountDefault / 100).toFixed(2));
  const [brand, setBrand] = useState("VISA");
  const [last4, setLast4] = useState("");
  return (
    <form className="sheet-form" onSubmit={(e) => { e.preventDefault(); onSave({ amountCents: toCents(amount), cardBrand: brand, cardLast4: last4 }); }}>
      <b>{title}</b>
      <Row>
        <Field label="Amount (USD)"><input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
        <CardFields brand={brand} setBrand={setBrand} last4={last4} setLast4={setLast4} />
      </Row>
      <Buttons busy={busy} label="Authorize" onCancel={onCancel} />
    </form>
  );
}

function DepositForm({ amount, shiftOpen, busy, onSave, onCancel }: { amount: number; shiftOpen: boolean; busy: boolean; onSave: (b: object) => void; onCancel: () => void }) {
  const [method, setMethod] = useState<"card_auth" | "card" | "cash">("card_auth");
  const [brand, setBrand] = useState("VISA");
  const [last4, setLast4] = useState("");
  const labels = { card_auth: "Card, authorize only", card: "Card, charge now", cash: "Cash" } as const;
  return (
    <form className="sheet-form" onSubmit={(e) => { e.preventDefault(); onSave(method === "cash" ? { method } : { method, cardBrand: brand, cardLast4: last4 }); }}>
      <b>Collect {dollars(amount)} security deposit</b>
      <div className="seg" style={{ gridTemplateColumns: "repeat(3, 1fr)", maxWidth: 480 }}>
        {(["card_auth", "card", "cash"] as const).map((m) => <button type="button" key={m} className={method === m ? "active" : ""} onClick={() => setMethod(m)}>{labels[m]}</button>)}
      </div>
      <p className="hint">{method === "card_auth" ? "Places a hold on the card. Nothing is charged unless the guest owes money at check-out; the rest of the hold is released."
        : method === "card" ? "Charges the card now. Anything not used is refunded at check-out." : "Cash goes in your drawer. Anything not used is paid back at check-out."}</p>
      {method === "cash" && !shiftOpen && <div className="form-error">Open your cash drawer first.</div>}
      {method !== "cash" && <Row><CardFields brand={brand} setBrand={setBrand} last4={last4} setLast4={setLast4} /></Row>}
      <Buttons busy={busy} label={method === "card_auth" ? "Authorize deposit" : "Collect deposit"} onCancel={onCancel} />
    </form>
  );
}

function ReasonForm({ title, amountMax, busy, onSave, onCancel }: { title: string; amountMax?: number; busy: boolean; onSave: (reason: string, amountCents?: number) => void; onCancel: () => void }) {
  const [reason, setReason] = useState("");
  const [amount, setAmount] = useState(amountMax != null ? (amountMax / 100).toFixed(2) : "");
  return (
    <form className="sheet-form" onSubmit={(e) => { e.preventDefault(); onSave(reason, amountMax != null ? toCents(amount) : undefined); }}>
      <b>{title}</b>
      <Row>
        {amountMax != null && <Field label={`Amount (max ${dollars(amountMax)})`}><input type="number" min="0.01" max={(amountMax / 100).toFixed(2)} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>}
        <Field label="Reason" wide><input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} autoFocus /></Field>
      </Row>
      <Buttons busy={busy} label="Confirm" onCancel={onCancel} />
    </form>
  );
}
