import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeftRight, Banknote, Calculator, ChevronDown, ChevronRight, CreditCard, Ellipsis, FileDown, Plus, Printer, RotateCw, SquarePen } from "lucide-react";
import { TestBadge, printUrl, useStation } from "./FrontDesk";
import { api, dollars } from "../api";
import { Field, Loading, useDialog, useLoad, useMe, useToast } from "../ui";

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const BRANDS = [["VISA", "Visa"], ["MC", "Mastercard"], ["AMEX", "Amex"], ["DISC", "Discover"]];
const KIND_LABEL: Record<string, string> = { room: "Room", tax: "Tax", incidental: "Charge", payment: "Payment", refund: "Refund", reversal: "Reversal", adjustment: "Adjustment", fee: "Fee", transfer_in: "Transfer in", transfer_out: "Transfer out" };
const toCents = (v: string) => Math.round(Number(v) * 100);

/** 2026-08-05 → 8/5/2026 (as on the classic PMS folio). */
const usDate = (d: string) => { const [y, m, day] = d.split("-"); return `${Number(m)}/${Number(day)}/${y}`; };
/** How the line got there. */
const postingType = (e: any) => e.postedBySystem === "night_audit" ? "Night audit" : e.postedBySystem === "shift4" ? "Card terminal"
  : ({ reversal: "Reversal", adjustment: "Adjustment", transfer_in: "Transfer in", transfer_out: "Transfer out", payment: "Payment", refund: "Refund" } as Record<string, string>)[e.kind] ?? "Manual";

/** The "•••" action menu on a folio line. */
function RowMenu({ items }: { items: { label: string; run: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // Fixed position so the scrolling table never cuts the menu off; opens upward near the bottom of the window.
    const r = ref.current!.getBoundingClientRect();
    const h = items.length * 36 + 12;
    setPos({ left: r.left, top: r.bottom + h + 8 > window.innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4 });
    const shut = () => setOpen(false);
    window.addEventListener("scroll", shut, true); window.addEventListener("resize", shut);
    const close = (ev: MouseEvent | KeyboardEvent) => { if (ev instanceof KeyboardEvent ? ev.key === "Escape" : !ref.current?.contains(ev.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close); document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); window.removeEventListener("scroll", shut, true); window.removeEventListener("resize", shut); };
  }, [open]);
  return (
    <div className="row-menu" ref={ref}>
      <button type="button" className="icon-btn" aria-haspopup="menu" aria-expanded={open} aria-label="Actions" disabled={!items.length} title={items.length ? "Actions" : "No actions for this line"} onClick={() => setOpen(!open)}><Ellipsis size={18} /></button>
      {open && pos && <div className="row-menu-list" role="menu" style={{ top: pos.top, left: pos.left }}>{items.map((i) => <button key={i.label} type="button" role="menuitem" onClick={() => { setOpen(false); i.run(); }}>{i.label}</button>)}</div>}
    </div>
  );
}

type Dialog =
  | { kind: "charge" } | { kind: "pay"; amount?: number; paysThrough?: string } | { kind: "authorize" } | { kind: "deposit" }
  | { kind: "refund"; payment: any } | { kind: "void"; payment: any } | { kind: "reverse"; entry: any }
  | { kind: "adjust"; entry?: any } | { kind: "transfer" } | { kind: "calc" } | { kind: "print" };

/** Folio for one reservation: charges, payments, deposit and corrections. */
export function FolioPanel({ data, onChanged, startPay }: { data: any; onChanged: () => void; startPay?: { amount?: number; n: number } | null }) {
  const { can } = useMe();
  const { station } = useStation();
  const toast = useToast();
  const popup = useDialog();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  // Opened from "Payment needed before check-in": go straight to Post Payment with the amount.
  useEffect(() => { if (startPay) setDialog({ kind: "pay", ...(startPay.amount ? { amount: startPay.amount } : {}) }); }, [startPay?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  if (!data) return <Loading />;
  const open = data.folio.status === "open";
  // Running balance over every line (oldest first), so a date filter still shows true balances.
  const running = new Map<string, number>();
  data.entries.reduce((sum: number, e: any) => { running.set(e.id, sum + e.amountCents); return sum + e.amountCents; }, 0);
  const toggle = (id: string) => setExpanded((x) => { const n = new Set(x); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const shown = data.entries.filter((e: any) => (!from || e.businessDate >= from) && (!to || e.businessDate <= to));
  const adjustable = data.entries.filter((e: any) => ["room", "fee", "incidental"].includes(e.kind) && !e.reversesEntryId && e.remainingCents > 0);

  const run = async (method: string, path: string, body: object, msg: string) => {
    setBusy(true);
    try {
      const r = await api<any>(method, path, body);
      // Adjust + refund: the server says whether the card refund went through.
      toast(r?.message ?? msg, r?.refund && r.refund.status !== "approved" ? "error" : "ok");
      setDialog(null); onChanged();
    }
    catch (e: any) { toast(e.message, "error"); if (e.status === 504) onChanged(); }
    finally { setBusy(false); }
  };

  const dep = data.deposit;
  return (
    <div className="panel res-panel folio">
      <div className="panel-head">
        <div><h2>Folio {data.folio.folioNumber} {!open && <span className="pill">Closed</span>}</h2>
          <span>{data.processorMode === "simulate" ? "Cards: Shift4 MOCK (fake Shift4 inside OnePMS), no real money moves" : data.processorMode === "sandbox" ? "Cards: Shift4 CERTIFICATION (test cards only)" : "Cards: Shift4 PRODUCTION"}
            {" · "}{station?.terminal ? <>terminal {station.terminal.name} {station.terminal.testMode && <TestBadge>Test</TestBadge>}</> : station ? `${station.name} has no card terminal` : "this computer isn't set to a station"}</span></div>
        <div className="action-row">
          <button className="btn sm" onClick={() => setDialog({ kind: "print" })}><Printer size={14} /> Print folio</button>
        </div>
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
        <div><span>Card authorized</span><b>{dollars(data.authorizedCents)}</b>
          {data.authorizations.length > 0 && <div className="auth-list">{data.authorizations.map((a: any) => (
            <div key={a.id}><span>{a.cardBrand} ••{a.cardLast4}: {dollars(a.amountCents)} held, {dollars(a.remainingCents)} left</span>
              {open && can("payment.take") && <button className="btn sm" disabled={busy} onClick={async () => {
                const v = await popup.ask({ title: "Increase this authorization", message: "For an extended stay: the extra amount is added to the same card hold (incremental authorization), not charged separately.", ok: "Increase", input: { label: "Extra amount (USD)", placeholder: "79.00" } });
                const cents = v ? toCents(v) : 0;
                if (cents > 0) run("POST", `/payments/${a.id}/increment`, { amountCents: cents, idempotencyKey: newKey() }, "Authorization increased");
              }}>Increase</button>}
            </div>
          ))}</div>}
        </div>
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
          {dialog.kind === "adjust" && <AdjustForm entries={adjustable} initial={dialog.entry} payments={data.payments} canRefund={can("folio.refund")} busy={busy} onCancel={() => setDialog(null)}
            onSave={(entryId, amountCents, reason, refundToPaymentId) => run("POST", `/folio-entries/${entryId}/adjust`, { amountCents, reason, idempotencyKey: newKey(), ...(refundToPaymentId ? { refundToPaymentId } : {}) }, refundToPaymentId ? "Adjusted and refunded to the card" : "Adjustment posted")} />}
          {dialog.kind === "transfer" && <TransferForm reservationId={data.folio.reservationId} balance={data.balanceCents} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/transfer`, { ...b, idempotencyKey: newKey() }, "Transferred")} />}
          {dialog.kind === "print" && <PrintPicker reservationId={data.folio.reservationId} entries={data.entries} onClose={() => setDialog(null)} />}
          {dialog.kind === "calc" && <PaymentCalculator reservationId={data.folio.reservationId} canPay={can("payment.take")}
            onPay={(amount, paysThrough) => setDialog({ kind: "pay", amount, ...(paysThrough ? { paysThrough } : {}) })} onCancel={() => setDialog(null)} />}
          {dialog.kind === "pay" && <PayForm key={dialog.amount ?? 0} balance={dialog.amount ?? data.balanceCents} folioBalance={data.balanceCents} auths={data.authorizations} cards={data.cardsOnFile} shiftOpen={data.myShiftOpen} busy={busy} onCancel={() => setDialog(null)}
            title={dialog.paysThrough ? `Take payment · next payment due ${new Date(dialog.paysThrough + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" })}` : undefined}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/payments`, { ...b, ...(dialog.paysThrough ? { paysThrough: dialog.paysThrough } : {}), idempotencyKey: newKey() }, "Payment approved")} />}
          {dialog.kind === "authorize" && <CheckInAuthorize data={data} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/folios/${data.folio.id}/authorize`, { ...b, idempotencyKey: newKey() }, "Card authorized")} />}
          {dialog.kind === "deposit" && <DepositForm amount={dep.requiredCents} shiftOpen={data.myShiftOpen} busy={busy} onCancel={() => setDialog(null)}
            onSave={(b) => run("POST", `/reservations/${data.folio.reservationId}/deposit`, { ...b, idempotencyKey: newKey() }, "Deposit collected")} />}
          {dialog.kind === "refund" && <ReasonForm title={dialog.payment.method === "card" ? `Refund back to the card it was charged on: ${dialog.payment.cardBrand} ••${dialog.payment.cardLast4}` : `Refund ${dialog.payment.method}`}
            amountMax={dialog.payment.refundableCents} busy={busy} onCancel={() => setDialog(null)}
            onSave={(reason, amountCents) => run("POST", `/payments/${dialog.payment.id}/refund`, { reason, amountCents, idempotencyKey: newKey() }, "Refund approved")} />}
          {dialog.kind === "void" && <ReasonForm title={`Void ${dollars(dialog.payment.amountCents)} ${dialog.payment.cardBrand} ••${dialog.payment.cardLast4}`} busy={busy} onCancel={() => setDialog(null)}
            onSave={(reason) => run("POST", `/payments/${dialog.payment.id}/void`, { reason, idempotencyKey: newKey() }, "Payment voided")} />}
          {dialog.kind === "reverse" && <ReasonForm title={`Reverse ${dialog.entry.description} (${dollars(dialog.entry.amountCents)})`} busy={busy} onCancel={() => setDialog(null)}
            onSave={(reason) => run("POST", `/folio-entries/${dialog.entry.id}/reverse`, { reason }, "Reversed")} />}
        </div>
      )}

      <div className="table-wrap folio-ledger"><table className="data-table compact">
        <thead><tr>
          <th className="fl-exp" aria-label="Details" /><th className="fl-act">Action</th><th>Date</th><th>Department</th><th>Posting Type</th>
          <th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th><th>Folio</th>
        </tr></thead>
        <tbody>
          {!shown.length && <tr><td colSpan={9} className="muted">{data.entries.length ? "Nothing posted between those dates." : "Nothing posted yet. Room and tax post each night at Close day."}</td></tr>}
          {shown.map((e: any) => {
            const pay = e.paymentTransactionId ? data.payments.find((p: any) => p.id === e.paymentTransactionId) : null;
            const actions = [
              open && can("folio.adjust") && adjustable.includes(e) && { label: "Adjust", run: () => setDialog({ kind: "adjust", entry: e }) },
              open && can("folio.adjust") && !e.isReversed && !e.reversesEntryId && e.remainingCents !== 0 && !["payment", "refund", "reversal", "transfer_in", "transfer_out"].includes(e.kind) && { label: "Reverse", run: () => setDialog({ kind: "reverse", entry: e }) },
              pay?.status === "approved" && { label: "Print receipt", run: () => printUrl(`/api/payments/${pay.id}/receipt`) },
              open && pay && pay.purpose === "folio" && pay.status === "approved" && pay.refundableCents > 0 && can("folio.refund") && { label: "Refund", run: () => setDialog({ kind: "refund", payment: pay }) },
              pay && pay.method === "card" && pay.status === "approved" && ["sale", "capture"].includes(pay.type) && pay.businessDate === data.businessDate && can("payment.void") && pay.refundableCents === pay.amountCents && pay.purpose === "folio" && { label: "Void", run: () => setDialog({ kind: "void", payment: pay }) },
            ].filter(Boolean) as { label: string; run: () => void }[];
            const isOpen = expanded.has(e.id);
            return (
              <Fragment key={e.id}>
                <tr className={`fl-row ${selected === e.id ? "selected" : ""} ${e.isReversed ? "row-muted" : e.kind === "reversal" ? "row-rev" : ""}`} onClick={() => setSelected(e.id)}>
                  <td className="fl-exp"><button type="button" className="icon-btn" aria-expanded={isOpen} aria-label={isOpen ? "Hide details" : "Show details"} onClick={(ev) => { ev.stopPropagation(); toggle(e.id); }}>{isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</button></td>
                  <td className="fl-act" onClick={(ev) => ev.stopPropagation()}><RowMenu items={actions} /></td>
                  <td>{usDate(e.businessDate)}</td>
                  <td>{e.department ?? e.description}{e.isReversed && <small className="muted"> (reversed)</small>}</td>
                  <td>{postingType(e)}</td>
                  <td className="num">{e.amountCents > 0 ? dollars(e.amountCents) : ""}</td>
                  <td className="num">{e.amountCents < 0 ? dollars(-e.amountCents) : ""}</td>
                  <td className={`num ${running.get(e.id)! > 0 ? "fl-due" : ""}`}>{dollars(running.get(e.id)!)}</td>
                  <td>A</td>
                </tr>
                {isOpen && <tr className="fl-detail"><td /><td colSpan={8}>
                  <dl>
                    <div><dt>Description</dt><dd>{e.description}</dd></div>
                    <div><dt>Code</dt><dd className="mono">{e.transactionCode}</dd></div>
                    {e.stayDate && <div><dt>For night</dt><dd>{usDate(e.stayDate)}</dd></div>}
                    <div><dt>Posted</dt><dd>{new Date(e.createdAt).toLocaleString("en-US", { month: "numeric", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })} by {e.postedBySystem === "night_audit" ? "Night audit" : e.by ?? "system"}</dd></div>
                    {pay && <div><dt>Payment</dt><dd>{pay.method === "card" ? `${pay.cardBrand} ••${pay.cardLast4}` : pay.method}{pay.authCode ? ` · auth ${pay.authCode}` : ""} · {pay.status}</dd></div>}
                    {e.remainingCents !== e.amountCents && !e.reversesEntryId && <div><dt>After adjustments</dt><dd>{dollars(e.remainingCents)}</dd></div>}
                  </dl>
                </td></tr>}
              </Fragment>
            );
          })}
          <tr className="total-row"><td colSpan={5}>Balance</td><td className="num">{dollars(data.chargesCents)}</td><td className="num">{dollars(data.creditsCents)}</td><td className="num">{dollars(data.balanceCents)}</td><td /></tr>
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
                {p.status === "approved" && <button className="btn sm" onClick={() => printUrl(`/api/payments/${p.id}/receipt`)}>Receipt</button>}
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

/**
 * The folio's current balance, big and colored: green when the hotel holds
 * the guest's money (credit or paid in full), red when the guest still owes.
 * With `paying`, also what it will be after this payment.
 */
export function BalanceLine({ cents, paying }: { cents: number; paying?: number }) {
  const tone = (c: number) => (c > 0 ? "owes" : "credit");
  const say = (c: number) => (c > 0 ? "guest owes" : c < 0 ? "credit on folio" : "paid in full");
  const after = paying != null && paying > 0 ? cents - paying : null;
  return (
    <div className="balance-line">
      <div className={`balance-now ${tone(cents)}`}><span>Current balance</span><b>{dollars(cents)}</b><small>{say(cents)}</small></div>
      {after != null && <div className={`balance-after ${tone(after)}`}>After this payment: <b>{dollars(after)}</b> <small>{say(after)}</small></div>}
    </div>
  );
}

const TENDERS: { group: string; items: { id: string; label: string; method: "cash" | "check" | "card"; brand?: string }[] }[] = [
  { group: "Cash", items: [{ id: "cash", label: "Cash", method: "cash" }, { id: "check", label: "Check / Money order", method: "check" }] },
  { group: "Cards", items: [
    { id: "VISA", label: "Visa", method: "card", brand: "VISA" }, { id: "MC", label: "Mastercard", method: "card", brand: "MC" },
    { id: "AMEX", label: "American Express", method: "card", brand: "AMEX" }, { id: "DISC", label: "Discover", method: "card", brand: "DISC" },
  ] },
];
const BRAND_NAME: Record<string, string> = { VISA: "Visa", MC: "Mastercard", AMEX: "American Express", DISC: "Discover" };

/**
 * Post payment. Pick how the guest pays (cash, check / money order, or the
 * card type); for a card, either the card is here (the station's Shift4
 * terminal reads it when you press OK) or charge a card on file (saved
 * Shift4 token or an open authorization). OnePMS never sees the card number.
 */
export function PayForm({ balance, folioBalance, auths, cards = [], shiftOpen, busy, onSave, onCancel, title = "Take payment", label }: {
  balance: number; folioBalance?: number; auths: any[]; cards?: any[]; shiftOpen: boolean; busy: boolean; onSave: (b: object) => void; onCancel: () => void; title?: string; label?: string;
}) {
  const { station } = useStation();
  const terminal = station?.terminal ?? null;
  const onFile = [
    ...cards.map((c: any) => ({ key: `pm:${c.id}`, brand: c.brand, text: `${BRAND_NAME[c.brand] ?? c.brand ?? "Card"} ••${c.last4}${c.expMonth ? ` exp ${String(c.expMonth).padStart(2, "0")}/${String(c.expYear).slice(-2)}` : ""}` })),
    ...auths.map((a: any) => ({ key: `auth:${a.id}`, brand: a.cardBrand, text: `${BRAND_NAME[a.cardBrand] ?? a.cardBrand} ••${a.cardLast4} (current auth ${dollars(a.remainingCents)})` })),
  ];
  const [tender, setTender] = useState<string | null>(null);
  const [amount, setAmount] = useState(balance > 0 ? (balance / 100).toFixed(2) : "");
  const [reference, setReference] = useState("");
  const [checkNo, setCheckNo] = useState("");
  const [how, setHow] = useState<"terminal" | "on_file">(terminal || !onFile.length ? "terminal" : "on_file");
  const [card, setCard] = useState(onFile[0]?.key ?? "");
  const [testCard, setTestCard] = useState("4242");
  const t = TENDERS.flatMap((g) => g.items).find((x) => x.id === tender) ?? null;
  const pickCard = (key: string) => {
    setCard(key);
    const brand = onFile.find((c) => c.key === key)?.brand;
    if (brand && TENDERS[1]!.items.some((x) => x.id === brand)) setTender(brand);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!t) return;
    const amountCents = toCents(amount);
    const ref = reference.trim() ? { reference: reference.trim() } : {};
    if (t.method === "cash") return onSave({ method: "cash", amountCents, ...ref });
    if (t.method === "check") return onSave({ method: "check", amountCents, checkNumber: checkNo || undefined, ...ref });
    if (how === "terminal") return onSave({ method: "card", entry: "terminal", cardBrand: t.brand, amountCents, ...(terminal?.testMode ? { testCardLast4: testCard } : {}), ...ref });
    const [kind, id] = card.split(":");
    const brand = onFile.find((c) => c.key === card)?.brand ?? t.brand;
    if (kind === "auth") {
      const a = auths.find((x: any) => x.id === id);
      return onSave({ method: "card", cardBrand: a.cardBrand, cardLast4: a.cardLast4, useAuthorizationId: id, amountCents, ...ref });
    }
    return onSave({ method: "card", entry: "on_file", paymentMethodId: id, cardBrand: brand, amountCents, ...ref });
  };
  const cantSend = !t || toCents(amount || "0") <= 0 || (t.method === "cash" && !shiftOpen) || (t.method === "card" && (how === "terminal" ? !terminal : !card));
  const waiting = busy && t?.method === "card" && how === "terminal";
  return (
    <form className="sheet-form pay-form" onSubmit={submit}>
      <b>{title}</b>
      {folioBalance != null && <BalanceLine cents={folioBalance} paying={toCents(amount || "0")} />}
      <div className="pay-grid">
        <div>
          {TENDERS.map((g) => (
            <div key={g.group} className="tender-group">
              <h4>{g.group}</h4>
              <div className="tender-buttons">
                {g.items.map((x) => <button type="button" key={x.id} className={`tender ${tender === x.id ? "active" : ""}`} onClick={() => setTender(x.id)}>{x.label}</button>)}
              </div>
            </div>
          ))}
          {t?.method === "cash" && !shiftOpen && <div className="form-error">Open your cash drawer first (Folios & Payments page).</div>}
          {t?.method === "check" && <Field label="Check / money order #"><input value={checkNo} onChange={(e) => setCheckNo(e.target.value)} /></Field>}
          {t?.method === "card" && (
            <div className="tender-group">
              <h4>{t.label}</h4>
              <label className="radio-line">
                <input type="radio" name="how" checked={how === "terminal"} onChange={() => setHow("terminal")} />
                <span><b>Card is present</b>: swipe, insert or tap on the Shift4 terminal. Press OK to send the amount to the terminal.
                  <small className="muted">{terminal ? <> Terminal: {terminal.name} {terminal.testMode && <TestBadge>Test</TestBadge>}</> : station ? ` ${station.name} has no terminal.` : " This computer isn't set to a station (top bar)."}</small>
                </span>
              </label>
              {how === "terminal" && terminal?.testMode && (
                <Field label="Test terminal: card the guest taps" hint="Test mode only. No real card is charged.">
                  <select value={testCard} onChange={(e) => setTestCard(e.target.value)}>
                    <option value="4242">••4242 approved</option><option value="0002">••0002 declined</option><option value="0119">••0119 no answer</option>
                  </select>
                </Field>
              )}
              <label className="radio-line">
                <input type="radio" name="how" checked={how === "on_file"} disabled={!onFile.length} onChange={() => setHow("on_file")} />
                <span><b>Use card on file</b>{!onFile.length && <small className="muted"> None yet. A card is saved (as a Shift4 token) after it's used once.</small>}</span>
              </label>
              {how === "on_file" && onFile.length > 0 && (
                <select value={card} onChange={(e) => pickCard(e.target.value)} style={{ marginLeft: 28, maxWidth: 360 }}>
                  {onFile.map((c) => <option key={c.key} value={c.key}>{c.text}</option>)}
                </select>
              )}
            </div>
          )}
          {!t && <p className="hint">Choose how the guest is paying.</p>}
        </div>
        <div className="pay-side">
          <Field label="Amount (USD)"><input className="pay-amount" type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
          <Field label="Reference" hint="Optional. Shows on the folio."><input value={reference} maxLength={60} onChange={(e) => setReference(e.target.value)} /></Field>
        </div>
      </div>
      {waiting && <div className="info-box"><CreditCard size={16} /> Waiting for the guest at {terminal?.name ?? "the terminal"}…</div>}
      <div className="action-row">
        <button className="btn success" disabled={busy || cantSend}>{busy ? (waiting ? "Waiting for terminal…" : "Working…") : label ?? "OK"}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/**
 * Check-in authorization: room + tax still expected for the stay, plus the
 * security deposit when it isn't held separately. E.g. $237 + $100 = $337.
 */
function CheckInAuthorize({ data, busy, onSave, onCancel }: { data: any; busy: boolean; onSave: (b: object) => void; onCancel: () => void }) {
  const rp = useLoad<any>(`/reservations/${data.folio.reservationId}/rate-periods`);
  if (!rp.data && !rp.error) return <Loading />;
  const stay = rp.data ? rp.data.totals.roomCents + rp.data.totals.taxCents : 0;
  const roomTax = Math.max(0, stay - data.creditsCents - data.authorizedCents);
  const security = data.deposit.heldCents > 0 ? 0 : data.deposit.requiredCents;
  const total = Math.max(roomTax + security, 100);
  return (
    <div>
      <div className="co-box" style={{ marginBottom: 10 }}>
        <div className="co-line"><span>Room + tax still expected for the stay</span><span>{dollars(roomTax)}</span></div>
        <div className="co-line"><span>Security deposit{data.deposit.heldCents > 0 ? " (already held separately)" : ""}</span><span>{dollars(security)}</span></div>
        <div className="co-line"><b>Authorization requested</b><b>{dollars(total)}</b></div>
      </div>
      <CardForm title="Authorize card (hold, not a charge)" amountDefault={total} busy={busy} onSave={onSave} onCancel={onCancel} />
    </div>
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

/** Card payments on this folio that can still take money back, newest first. */
const refundableCards = (payments: any[]) => payments.filter((p) => p.method === "card" && p.purpose === "folio" && p.status === "approved" && (p.type === "sale" || p.type === "capture") && p.refundableCents > 0);

function AdjustForm({ entries, initial, payments, canRefund, busy, onSave, onCancel }: {
  entries: any[]; initial?: any; payments: any[]; canRefund: boolean; busy: boolean;
  onSave: (entryId: string, amountCents: number, reason: string, refundToPaymentId: string | null) => void; onCancel: () => void;
}) {
  const [id, setId] = useState<string>(initial?.id ?? entries[0]?.id ?? "");
  const e = entries.find((x) => x.id === id);
  const [amount, setAmount] = useState(e ? (e.remainingCents / 100).toFixed(2) : "");
  const [reason, setReason] = useState("");
  const cards = canRefund ? refundableCards(payments) : [];
  const [toCard, setToCard] = useState(false);
  const [cardId, setCardId] = useState(cards[0]?.id ?? "");
  const card = cards.find((c) => c.id === cardId);
  const tooMuch = toCard && card && toCents(amount || "0") > card.refundableCents;
  return (
    <form className="sheet-form" onSubmit={(ev) => { ev.preventDefault(); onSave(id, toCents(amount), reason, toCard && cardId ? cardId : null); }}>
      <b>Post adjustment (take money off a charge)</b>
      <Row>
        <Field label="Charge" wide><select value={id} onChange={(ev) => { setId(ev.target.value); const x = entries.find((y) => y.id === ev.target.value); if (x) setAmount((x.remainingCents / 100).toFixed(2)); }}>
          {entries.map((x) => <option key={x.id} value={x.id}>{x.businessDate} · {x.description} · {dollars(x.remainingCents)} left</option>)}
        </select></Field>
        <Field label="Amount to take off (USD)" hint={e?.kind === "room" ? "Room tax comes off in the same proportion." : undefined}>
          <input type="number" min="0.01" max={e ? (e.remainingCents / 100).toFixed(2) : undefined} step="0.01" value={amount} onChange={(ev) => setAmount(ev.target.value)} required /></Field>
        <Field label="Reason"><input value={reason} onChange={(ev) => setReason(ev.target.value)} required minLength={3} placeholder="e.g. noise complaint" /></Field>
      </Row>
      {cards.length > 0 ? (
        <div className="refund-choice">
          <label className="radio-line"><input type="radio" checked={!toCard} onChange={() => setToCard(false)} /><span><b>Leave it as a credit on the folio</b><small className="muted">Used for the next nights or charges.</small></span></label>
          <label className="radio-line"><input type="radio" checked={toCard} onChange={() => setToCard(true)} />
            <span><b>Send it back to the card it was charged on</b><small className="muted">A refund to the card through Shift4{e?.kind === "room" ? ", including the room tax taken off" : ""}.</small></span>
          </label>
          {toCard && (
            <select value={cardId} onChange={(ev) => setCardId(ev.target.value)} style={{ marginLeft: 28, maxWidth: 380 }}>
              {cards.map((c) => <option key={c.id} value={c.id}>{c.cardBrand} ••{c.cardLast4} · paid {dollars(c.amountCents)} on {c.businessDate} · {dollars(c.refundableCents)} refundable</option>)}
            </select>
          )}
          {tooMuch && <p className="form-error" style={{ margin: 0 }}>Only {dollars(card.refundableCents)} can go back to that card. Pick another card or leave it as a credit.</p>}
        </div>
      ) : canRefund && <p className="hint" style={{ margin: 0 }}>No card payment on this folio to send it back to, so it stays as a credit.</p>}
      <Buttons busy={busy} label={toCard ? "Adjust and refund to card" : "Post adjustment"} onCancel={onCancel} />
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
 * Payment calculator, by dates, never past departure:
 *  - New stay: check-in date → departure date.
 *  - Extension: where the guest is paid through (next payment due) → the new
 *    next payment due, at most the departure date.
 * Taking the payment from here sets "Next payment due" to the pay-through date.
 */
function PaymentCalculator({ reservationId, canPay, onPay, onCancel }: { reservationId: string; canPay: boolean; onPay: (amountCents: number, paysThrough?: string) => void; onCancel: () => void }) {
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const [useRoom, setUseRoom] = useState(true);
  const [useBalance, setUseBalance] = useState<boolean | null>(null); // null = default (on when the guest owes)
  const [useExtra, setUseExtra] = useState(false);
  const [extra, setExtra] = useState("");
  const [updateDue, setUpdateDue] = useState(true);
  const qs = new URLSearchParams({ ...(range.from ? { from: range.from } : {}), ...(range.to ? { to: range.to } : {}) }).toString();
  const calc = useLoad<any>(`/reservations/${reservationId}/pay-calc${qs ? `?${qs}` : ""}`);
  const pretty = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" });
  const plusDays = (d: string, k: number) => new Date(Date.parse(d + "T00:00:00Z") + k * 86_400_000).toISOString().slice(0, 10);
  if (!calc.data) return <div className="sheet-form"><b>Payment calculator</b><Loading error={calc.error} />{calc.error && <div className="action-row"><button type="button" className="btn" onClick={() => setRange({})}>Reset dates</button></div>}</div>;

  const { balanceCents, departureDate, arrivalDate, from, to, extending } = calc.data;
  const all: any[] = calc.data.nights;
  const cost = (xs: any[]) => xs.reduce((a, x) => a + x.rateCents + x.taxCents, 0);
  // Nights before "from" are already paid (credit on the folio) or still owed: either way part of the balance.
  const owed = balanceCents + cost(all.filter((x) => x.beforeFrom));
  const list = all.filter((x) => !x.beforeFrom);
  const room = list.reduce((a, x) => a + x.rateCents, 0);
  const tax = list.reduce((a, x) => a + x.taxCents, 0);
  const exemptNights = list.filter((x) => x.exempt).length;
  const rates = [...new Set(list.map((x) => x.rateCents))];
  const balOn = useBalance ?? owed > 0;
  const extraCents = useExtra ? toCents(extra || "0") : 0;
  const total = (useRoom ? room + tax : 0) + (balOn ? owed : 0) + extraCents;
  // Next payment due only moves when the nights are being paid for and the box is ticked.
  const paysThrough = useRoom && updateDue && list.length ? to : undefined;
  const setTo = (d: string) => setRange({ from, to: d > departureDate ? departureDate : d });

  return (
    <div className="sheet-form">
      <b>Payment calculator</b>
      <BalanceLine cents={balanceCents} />
      <p className="hint" style={{ margin: 0 }}>
        {extending ? <>Extension: guest is paid through <b>{pretty(calc.data.nextPaymentDue)}</b>, so this starts there.</> : <>From the check-in date, <b>{pretty(arrivalDate)}</b>.</>}
        {" "}Departure is <b>{pretty(departureDate)}</b>; nights can't go past it (extend the stay first).
      </p>
      <Row>
        <Field label="Show charges from"><input type="date" value={from} min={arrivalDate} max={plusDays(departureDate, -1)} onChange={(e) => e.target.value && setRange({ from: e.target.value, to: range.to && range.to > e.target.value ? range.to : undefined })} /></Field>
        <Field label="To">
          <div className="calc-nights">
            <input type="date" value={to} min={plusDays(from, 1)} max={departureDate} onChange={(e) => e.target.value && setTo(e.target.value)} />
            {[7, 14, 30].map((k) => plusDays(from, k) < departureDate && <button type="button" key={k} className={`btn sm ${to === plusDays(from, k) ? "primary" : ""}`} onClick={() => setTo(plusDays(from, k))}>+{k === 30 ? "30 days" : `${k / 7} wk`}</button>)}
            <button type="button" className={`btn sm ${to === departureDate ? "primary" : ""}`} onClick={() => setTo(departureDate)}>To departure</button>
          </div>
        </Field>
      </Row>

      <table className="calc-table">
        <thead><tr><th>Summary of charges</th><th className="num"></th><th className="pick">Include</th></tr></thead>
        <tbody>
          <tr>
            <td>Room + tax, {list.length} night{list.length === 1 ? "" : "s"}{list.length ? ` (${pretty(list[0].date)} – ${pretty(plusDays(list.at(-1).date, 1))})` : ""}
              <small className="muted"> {rates.length === 1 ? `${dollars(rates[0])}/night` : rates.length ? "rates vary" : ""} + {dollars(tax)} tax{calc.data.taxExempt ? ` (tax exempt: ${calc.data.taxExemptReason ?? "set by manager"})` : exemptNights ? ` (${exemptNights} tax-exempt night${exemptNights === 1 ? "" : "s"})` : ""}</small>
              {rates.length > 1 && <div className="calc-rates">{list.map((x) => <span key={x.date}>{pretty(x.date)} {dollars(x.rateCents)}</span>)}</div>}
            </td>
            <td className="num"><b>{dollars(room + tax)}</b></td>
            <td className="pick"><input type="checkbox" checked={useRoom} onChange={(e) => setUseRoom(e.target.checked)} aria-label="Include room and tax" /></td>
          </tr>
          <tr>
            <td>Current balance{owed !== balanceCents ? <small className="muted"> (incl. nights before {pretty(from)})</small> : null}</td>
            <td className={`num ${owed > 0 ? "amt-owed" : "amt-credit"}`}><b>{dollars(owed)}</b></td>
            <td className="pick"><input type="checkbox" checked={balOn} onChange={(e) => setUseBalance(e.target.checked)} aria-label="Include current balance" /></td>
          </tr>
          <tr>
            <td>Additional amount / deposit</td>
            <td className="num"><input type="number" min="0" step="0.01" placeholder="0.00" value={extra} onChange={(e) => { setExtra(e.target.value); setUseExtra(!!e.target.value && Number(e.target.value) > 0); }} /></td>
            <td className="pick"><input type="checkbox" checked={useExtra} onChange={(e) => setUseExtra(e.target.checked)} aria-label="Include additional amount" /></td>
          </tr>
          <tr className="total">
            <td>Total payment amount</td>
            <td className="num"><b>{dollars(Math.max(0, total))}</b></td>
            <td />
          </tr>
        </tbody>
      </table>
      {total < 0 && <p className="hint" style={{ margin: 0 }}>The credit on the folio already covers this.</p>}
      <label className="check">
        <input type="checkbox" checked={updateDue && useRoom} disabled={!useRoom} onChange={(e) => setUpdateDue(e.target.checked)} />
        Update next payment due date to <b>{pretty(to)}</b>{to === departureDate ? " (departure)" : ""}
        {!useRoom && <small className="muted"> (only when room nights are included)</small>}
      </label>
      <p className="hint" style={{ margin: 0 }}>Untick it to take money without changing the next payment due date. The departure date never changes here.</p>
      <div className="action-row">
        {canPay && <button type="button" className="btn primary" disabled={total <= 0} onClick={() => onPay(total, paysThrough)}>Take {dollars(Math.max(0, total))} payment</button>}
        <button type="button" className="btn" onClick={onCancel}>Close</button>
      </div>
    </div>
  );
}

/** Print folio: tick the charges and payments to print. The printed balance is for the ticked lines. */
function PrintPicker({ reservationId, entries, onClose }: { reservationId: string; entries: any[]; onClose: () => void }) {
  const [on, setOn] = useState<Set<string>>(() => new Set(entries.map((e) => e.id)));
  const isPay = (e: any) => ["payment", "refund"].includes(e.kind);
  const pick = (f: (e: any) => boolean) => setOn(new Set(entries.filter(f).map((e) => e.id)));
  const toggle = (id: string) => { const n = new Set(on); n.has(id) ? n.delete(id) : n.add(id); setOn(n); };
  const total = entries.filter((e) => on.has(e.id)).reduce((a, e) => a + e.amountCents, 0);
  const exclude = entries.filter((e) => !on.has(e.id)).map((e) => e.id).join(",");
  const url = (pdf: boolean) => `/api/reservations/${reservationId}/folio/print?${new URLSearchParams({ ...(pdf ? { format: "pdf" } : {}), ...(exclude ? { exclude } : {}) })}`;
  return (
    <div className="sheet-form">
      <b>Print folio</b>
      <div className="action-row">
        <span className="muted">Select:</span>
        <button type="button" className="btn sm" onClick={() => pick(() => true)}>All</button>
        <button type="button" className="btn sm" onClick={() => pick((e) => !isPay(e))}>Charges only</button>
        <button type="button" className="btn sm" onClick={() => pick(isPay)}>Payments only</button>
        <button type="button" className="btn sm" onClick={() => pick(() => false)}>None</button>
      </div>
      <div className="table-wrap print-pick"><table className="data-table compact">
        <thead><tr><th style={{ width: 36 }}></th><th>Date</th><th>Description</th><th style={{ textAlign: "right" }}>Amount</th></tr></thead>
        <tbody>{entries.map((e) => (
          <tr key={e.id} className={on.has(e.id) ? "" : "row-muted"} onClick={() => toggle(e.id)} style={{ cursor: "pointer" }}>
            <td><input type="checkbox" checked={on.has(e.id)} onChange={() => toggle(e.id)} onClick={(ev) => ev.stopPropagation()} aria-label={`Print ${e.description}`} /></td>
            <td>{e.stayDate ?? e.businessDate}</td><td className="wrap">{e.description}</td>
            <td style={{ textAlign: "right" }} className={e.amountCents < 0 ? "amt-credit" : ""}>{dollars(e.amountCents)}</td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="calc-line total"><span>{on.size} of {entries.length} lines · balance of the printed lines</span><b>{dollars(total)}</b></div>
      <div className="action-row">
        <button type="button" className="btn primary" disabled={!on.size} onClick={() => printUrl(url(false))}><Printer size={14} /> Print</button>
        <a className={`btn ${on.size ? "" : "disabled"}`} href={on.size ? url(true) : undefined}><FileDown size={14} /> PDF</a>
        <button type="button" className="btn" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
