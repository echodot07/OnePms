import { useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeftRight, Banknote, Calculator, CreditCard, Plus, RotateCw, SquarePen } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, useDialog, useLoad, useMe, useToast } from "../ui";

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const BRANDS = [["VISA", "Visa"], ["MC", "Mastercard"], ["AMEX", "Amex"], ["DISC", "Discover"]];
const KIND_LABEL: Record<string, string> = { room: "Room", tax: "Tax", incidental: "Charge", payment: "Payment", refund: "Refund", reversal: "Reversal", adjustment: "Adjustment", fee: "Fee", transfer_in: "Transfer in", transfer_out: "Transfer out" };
const toCents = (v: string) => Math.round(Number(v) * 100);

type Dialog =
  | { kind: "charge" } | { kind: "pay"; amount?: number } | { kind: "authorize" } | { kind: "deposit" }
  | { kind: "refund"; payment: any } | { kind: "void"; payment: any } | { kind: "reverse"; entry: any }
  | { kind: "adjust"; entry?: any } | { kind: "transfer" } | { kind: "calc" };

/** Folio for one reservation: charges, payments, deposit and corrections. */
export function FolioPanel({ data, onChanged }: { data: any; onChanged: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const popup = useDialog();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  if (!data) return <Loading />;
  const open = data.folio.status === "open";
  const shown = data.entries.filter((e: any) => (!from || e.businessDate >= from) && (!to || e.businessDate <= to));
  const adjustable = data.entries.filter((e: any) => ["room", "fee", "incidental"].includes(e.kind) && !e.reversesEntryId && e.remainingCents > 0);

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
      </div>

      <div className="folio-toolbar">
        <button className="btn sm" disabled={!open || !can("folio.post")} onClick={() => setDialog({ kind: "charge" })}><Plus size={16} /> Post Charge</button>
        <button className="btn sm" disabled={!open || !can("payment.take")} onClick={() => setDialog({ kind: "pay" })}><Banknote size={16} /> Post Payment</button>
        <button className="btn sm" disabled={!open || !can("folio.adjust") || !adjustable.length} onClick={() => setDialog({ kind: "adjust" })} title={adjustable.length ? "" : "No charges to adjust"}><SquarePen size={16} /> Post Adjustment</button>
        <button className="btn sm" disabled={!open || !can("folio.adjust") || data.balanceCents <= 0} onClick={() => setDialog({ kind: "transfer" })} title={data.balanceCents > 0 ? "" : "Nothing owed to transfer"}><ArrowLeftRight size={16} /> Transfer</button>
        <button className="btn sm" disabled={!open} onClick={() => setDialog({ kind: "calc" })}><Calculator size={16} /> Payment Calculator</button>
        <button className="btn sm" disabled={!open || !can("payment.take")} onClick={() => setDialog({ kind: "authorize" })}><CreditCard size={16} /> Authorize Card</button>
        <span className="folio-range">Results between
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" /> and
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          {(from || to) && <button className="btn sm" onClick={() => { setFrom(""); setTo(""); }}>All</button>}
        </span>
        <button className="btn sm" onClick={onChanged}><RotateCw size={16} /> Reload</button>
        <button className="btn sm" disabled title="Company billing is off for now">Routing ⚙</button>
        <span className={`folio-bal ${data.balanceCents > 0 ? "due" : data.balanceCents < 0 ? "credit" : ""}`}>Balance <b>{dollars(data.balanceCents)}</b></span>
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
            <button className="btn sm" disabled={busy} onClick={async () => (await popup.confirm({ title: `Return the ${dollars(dep.heldCents)} deposit?`, message: "The deposit goes back to the guest's card.", ok: "Return deposit" })) && run("POST", `/reservations/${data.folio.reservationId}/deposit/return`, { idempotencyKey: newKey() }, "Deposit returned")}>Return</button>}
        </div>
      </div>

      {dialog && (
        <div className="inline-form" style={{ margin: "0 16px 14px" }}>
          {dialog.kind === "charge" && <ChargeForm codes={data.chargeCodes} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/charges`, { ...b, idempotencyKey: newKey() }, "Charge posted")} />}
          {dialog.kind === "adjust" && <AdjustForm entries={adjustable} initial={dialog.entry} busy={busy} onCancel={() => setDialog(null)}
            onSave={(entryId, amountCents, reason) => run("POST", `/folio-entries/${entryId}/adjust`, { amountCents, reason, idempotencyKey: newKey() }, "Adjustment posted")} />}
          {dialog.kind === "transfer" && <TransferForm reservationId={data.folio.reservationId} balance={data.balanceCents} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/transfer`, { ...b, idempotencyKey: newKey() }, "Transferred")} />}
          {dialog.kind === "calc" && <PaymentCalculator reservationId={data.folio.reservationId} canPay={can("payment.take")}
            onPay={(amount) => setDialog({ kind: "pay", amount })} onCancel={() => setDialog(null)} />}
          {dialog.kind === "pay" && <PayForm key={dialog.amount ?? 0} balance={dialog.amount ?? data.balanceCents} auths={data.authorizations} shiftOpen={data.myShiftOpen} busy={busy} onCancel={() => setDialog(null)}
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
          {!shown.length && <tr><td colSpan={7} className="muted">{data.entries.length ? "Nothing posted between those dates." : "Nothing posted yet. Room and tax post each night at Close day."}</td></tr>}
          {shown.map((e: any) => (
            <tr key={e.id} className={e.isReversed ? "row-muted" : e.kind === "reversal" ? "row-rev" : ""}>
              <td>{e.businessDate}</td>
              <td><span className="pill">{KIND_LABEL[e.kind] ?? e.kind}</span> {e.transactionCode}</td>
              <td>{e.description}{e.isReversed && <small className="muted"> (reversed)</small>}</td>
              <td style={{ textAlign: "right" }}>{e.amountCents > 0 ? dollars(e.amountCents) : ""}</td>
              <td style={{ textAlign: "right" }}>{e.amountCents < 0 ? dollars(-e.amountCents) : ""}</td>
              <td><small className="muted">{e.postedBySystem === "night_audit" ? "Night audit" : e.by ?? ""}</small></td>
              <td className="action-row">
                {open && can("folio.adjust") && adjustable.includes(e) && <button className="btn sm" onClick={() => setDialog({ kind: "adjust", entry: e })}>Adjust</button>}
                {open && can("folio.adjust") && !e.isReversed && !e.reversesEntryId && e.remainingCents !== 0 && !["payment", "refund", "reversal", "transfer_in", "transfer_out"].includes(e.kind) &&
                  <button className="btn sm" onClick={() => setDialog({ kind: "reverse", entry: e })}>Reverse</button>}
              </td>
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

function AdjustForm({ entries, initial, busy, onSave, onCancel }: { entries: any[]; initial?: any; busy: boolean; onSave: (entryId: string, amountCents: number, reason: string) => void; onCancel: () => void }) {
  const [id, setId] = useState<string>(initial?.id ?? entries[0]?.id ?? "");
  const e = entries.find((x) => x.id === id);
  const [amount, setAmount] = useState(e ? (e.remainingCents / 100).toFixed(2) : "");
  const [reason, setReason] = useState("");
  return (
    <form className="sheet-form" onSubmit={(ev) => { ev.preventDefault(); onSave(id, toCents(amount), reason); }}>
      <b>Post adjustment (take money off a charge)</b>
      <Row>
        <Field label="Charge" wide><select value={id} onChange={(ev) => { setId(ev.target.value); const x = entries.find((y) => y.id === ev.target.value); if (x) setAmount((x.remainingCents / 100).toFixed(2)); }}>
          {entries.map((x) => <option key={x.id} value={x.id}>{x.businessDate} · {x.description} · {dollars(x.remainingCents)} left</option>)}
        </select></Field>
        <Field label="Amount to take off (USD)" hint={e?.kind === "room" ? "Room tax comes off in the same proportion." : undefined}>
          <input type="number" min="0.01" max={e ? (e.remainingCents / 100).toFixed(2) : undefined} step="0.01" value={amount} onChange={(ev) => setAmount(ev.target.value)} required /></Field>
        <Field label="Reason"><input value={reason} onChange={(ev) => setReason(ev.target.value)} required minLength={3} placeholder="e.g. noise complaint" /></Field>
      </Row>
      <Buttons busy={busy} label="Post adjustment" onCancel={onCancel} />
    </form>
  );
}

function TransferForm({ reservationId, balance, busy, onSave, onCancel }: { reservationId: string; balance: number; busy: boolean; onSave: (b: object) => void; onCancel: () => void }) {
  const [q, setQ] = useState("");
  const [target, setTarget] = useState<any>(null);
  const [amount, setAmount] = useState((balance / 100).toFixed(2));
  const [reason, setReason] = useState("");
  const term = q.trim();
  const found = useLoad<any>(term.length >= 2 ? `/reservation-search?status=live&limit=15&${/^\d+$/.test(term) ? `room=${term}` : `lastName=${encodeURIComponent(term)}`}` : null);
  const rows = (found.data?.rows ?? []).filter((r: any) => r.id !== reservationId);
  return (
    <form className="sheet-form" onSubmit={(e) => { e.preventDefault(); if (target) onSave({ toReservationId: target.id, amountCents: toCents(amount), reason }); }}>
      <b>Transfer to another guest's folio</b>
      {!target ? (
        <>
          <Field label="Find the guest (last name or room #)"><input value={q} onChange={(e) => setQ(e.target.value)} autoFocus placeholder="e.g. Smith or 212" /></Field>
          <div className="pick-list">
            {term.length < 2 ? <small className="muted">Type at least 2 letters or a room number.</small>
              : !found.data ? <small className="muted">Searching…</small>
              : !rows.length ? <small className="muted">No reserved or in-house guest found.</small>
              : rows.map((r: any) => (
                <button type="button" key={r.id} onClick={() => setTarget(r)}>
                  <b>{r.lastName}, {r.firstName}</b> <small>{r.roomNumber ? `Room ${r.roomNumber}` : "No room"} · {r.arrivalDate} → {r.departureDate} · balance {dollars(r.balanceCents)}</small>
                </button>
              ))}
          </div>
          <div className="action-row"><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
        </>
      ) : (
        <>
          <p>To <b>{target.firstName} {target.lastName}</b>{target.roomNumber ? `, room ${target.roomNumber}` : ""} <button type="button" className="btn sm" onClick={() => setTarget(null)}>Change</button></p>
          <Row>
            <Field label={`Amount (up to ${dollars(balance)})`}><input type="number" min="0.01" max={(balance / 100).toFixed(2)} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
            <Field label="Reason" wide><input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} placeholder="e.g. friend is paying" /></Field>
          </Row>
          <Buttons busy={busy} label="Transfer" onCancel={onCancel} />
        </>
      )}
    </form>
  );
}

/**
 * Payment calculator: N nights × this guest's rate + tax (none after the
 * long-stay night), plus what's already owed. Or: how far an amount goes.
 */
function PaymentCalculator({ reservationId, canPay, onPay, onCancel }: { reservationId: string; canPay: boolean; onPay: (amountCents: number) => void; onCancel: () => void }) {
  const [mode, setMode] = useState<"nights" | "amount">("nights");
  const [count, setCount] = useState("7");
  const [amount, setAmount] = useState("");
  const n = Math.min(120, Math.max(1, Math.floor(Number(count) || 1)));
  const calc = useLoad<any>(`/reservations/${reservationId}/pay-calc?nights=${mode === "nights" ? n : 120}`);
  const pretty = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" });
  const nextDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  if (!calc.data) return <div className="sheet-form"><b>Payment calculator</b><Loading error={calc.error} /></div>;

  const { balanceCents, departureDate } = calc.data;
  const all: any[] = calc.data.nights;
  const owed = balanceCents; // negative = credit already on the folio

  // "How far does $ go": whole nights the amount covers after the balance.
  let covered = all.length ? n : 0, extra = 0;
  if (mode === "amount") {
    let left = toCents(amount || "0") - owed;
    covered = 0;
    if (left >= 0) for (const x of all) { if (left < x.rateCents + x.taxCents) break; left -= x.rateCents + x.taxCents; covered++; }
    extra = left;
  }
  const list = all.slice(0, covered);
  const room = list.reduce((a, x) => a + x.rateCents, 0);
  const tax = list.reduce((a, x) => a + x.taxCents, 0);
  const exemptNights = list.filter((x) => x.exempt).length;
  const pastDeparture = list.filter((x) => x.afterDeparture).length;
  const due = Math.max(0, owed + room + tax);
  // Same rate every night → "7 × $50.00"; otherwise list each rate.
  const rates = [...new Set(list.map((x) => x.rateCents))];
  const last = list.at(-1);

  return (
    <div className="sheet-form">
      <b>Payment calculator</b>
      <div className="seg" style={{ gridTemplateColumns: "repeat(2, 1fr)", maxWidth: 420 }}>
        <button type="button" className={mode === "nights" ? "active" : ""} onClick={() => setMode("nights")}>Pay for nights</button>
        <button type="button" className={mode === "amount" ? "active" : ""} onClick={() => setMode("amount")}>How far does $ go?</button>
      </div>
      <Row>
        {mode === "nights" ? (
          <Field label="Nights to pay for">
            <div className="calc-nights">
              <input type="number" min={1} max={120} value={count} onChange={(e) => setCount(e.target.value)} />
              {[1, 7, 14, 30].map((k) => <button type="button" key={k} className={`btn sm ${n === k ? "primary" : ""}`} onClick={() => setCount(String(k))}>{k}</button>)}
            </div>
          </Field>
        ) : (
          <Field label="Guest pays (USD)"><input type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus /></Field>
        )}
      </Row>

      {mode === "amount" && amount && toCents(amount) < owed ? (
        <p className="form-error">Not enough for the balance: {dollars(owed - toCents(amount))} short.</p>
      ) : (
        <div className="calc-box">
          <div className="calc-line"><span>{list.length} night{list.length === 1 ? "" : "s"} × {rates.length === 1 ? dollars(rates[0]) : "rates below"}</span><b>{dollars(room)}</b></div>
          {rates.length > 1 && <div className="calc-rates">{list.map((x) => <span key={x.date}>{pretty(x.date)} {dollars(x.rateCents)}</span>)}</div>}
          <div className="calc-line"><span>Tax{calc.data.taxExempt ? ` (tax exempt: ${calc.data.taxExemptReason ?? "set by manager"})` : exemptNights ? ` (${list.length - exemptNights} taxed night${list.length - exemptNights === 1 ? "" : "s"}; ${exemptNights} tax-exempt, past night 30)` : ""}</span><b>{dollars(tax)}</b></div>
          {owed !== 0 && <div className="calc-line"><span>{owed > 0 ? "Balance already owed" : "Credit already on folio"}</span><b>{owed > 0 ? "+" : "−"} {dollars(Math.abs(owed))}</b></div>}
          <div className="calc-line total"><span>{mode === "amount" ? "Guest pays" : "Total to pay"}</span><b>{dollars(mode === "amount" ? toCents(amount || "0") : due)}</b></div>
          {last && <p className="hint" style={{ margin: 0 }}>Pays through the night of <b>{pretty(last.date)}</b>. Next payment due <b>{pretty(nextDay(last.date))}</b>.{mode === "amount" && extra > 0 ? ` ${dollars(extra)} extra stays as credit.` : ""}</p>}
          {pastDeparture > 0 && <p className="form-error" style={{ margin: 0 }}>{pastDeparture} night{pastDeparture === 1 ? " is" : "s are"} after the departure date ({pretty(departureDate)}). Extend the stay to match.</p>}
        </div>
      )}
      <div className="action-row">
        {canPay && <button type="button" className="btn primary" disabled={mode === "nights" ? due <= 0 : toCents(amount || "0") <= 0}
          onClick={() => onPay(mode === "nights" ? due : toCents(amount))}>Take {dollars(mode === "nights" ? due : toCents(amount || "0"))} payment</button>}
        <button type="button" className="btn" onClick={onCancel}>Close</button>
      </div>
    </div>
  );
}
