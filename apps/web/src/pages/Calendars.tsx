import { useState, type FormEvent } from "react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, useDialog, useLoad, useMe, useToast } from "../ui";

const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const dow = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
const weekend = (d: string) => { const x = new Date(d + "T00:00:00Z").getUTCDay(); return x === 5 || x === 6; };

function DateNav({ from, setFrom, days, setDays }: { from: string; setFrom: (d: string) => void; days: number; setDays: (n: number) => void }) {
  const { me } = useMe();
  return (
    <div className="filterbar">
      <button className="btn sm" onClick={() => setFrom(addDays(from, -days))}>◀</button>
      <input type="date" className="search-sm" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
      <button className="btn sm" onClick={() => setFrom(addDays(from, days))}>▶</button>
      <button className="btn sm" onClick={() => setFrom(me.businessDate)}>Today</button>
      <select className="select-sm" value={days} onChange={(e) => setDays(Number(e.target.value))}>
        <option value={7}>7 days</option><option value={14}>14 days</option><option value={31}>31 days</option>
      </select>
    </div>
  );
}

// ================================================================ Availability (grid + room chart)
export function Availability({ tab }: { tab: string | undefined }) {
  const { me } = useMe();
  const [from, setFrom] = useState(me.businessDate);
  const [days, setDays] = useState(14);
  const view = tab === "chart" ? "chart" : "grid";
  return (
    <>
      <PageHead eyebrow="Front desk" title="Availability" sub="Rooms left to sell, and who is in which room." />
      <div className="subnav">
        <a href="#/availability/grid" className={`subnav-link ${view === "grid" ? "active" : ""}`}>Rooms left</a>
        <a href="#/availability/chart" className={`subnav-link ${view === "chart" ? "active" : ""}`}>Room chart</a>
      </div>
      <DateNav from={from} setFrom={setFrom} days={days} setDays={setDays} />
      {view === "grid" ? <Grid from={from} days={days} /> : <RoomChart from={from} days={days} />}
    </>
  );
}

function Grid({ from, days }: { from: string; days: number }) {
  const { data, error } = useLoad<any>(`/calendar/availability?from=${from}&days=${days}`);
  if (!data) return <Loading error={error} />;
  return (
    <div className="panel">
      <div className="table-wrap"><table className="cal-table">
        <thead><tr><th className="sticky-col">Room type</th>{data.dates.map((d: string) => <th key={d} className={weekend(d) ? "wkend" : ""}><small>{dow(d)}</small><br />{md(d)}</th>)}</tr></thead>
        <tbody>
          {data.types.map((t: any) => (
            <tr key={t.id}>
              <td className="sticky-col"><b>{t.code}</b><small className="muted" style={{ display: "block" }}>{t.physical} rooms</small></td>
              {t.days.map((d: any) => {
                const cls = d.stopSell ? "cell-stop" : d.available <= 0 ? "cell-full" : d.available <= 2 ? "cell-low" : "cell-ok";
                return (
                  <td key={d.date} className={`${cls} ${weekend(d.date) ? "wkend" : ""}`} title={`${d.sold} sold · ${d.outOfOrder} out of order`}>
                    <b>{d.stopSell ? "STOP" : d.available}</b>
                    {d.barCents != null && <small>{dollars(d.barCents).replace(".00", "")}</small>}
                    <span className="flags">{d.minStay ? `min${d.minStay} ` : ""}{d.closedToArrival ? "CTA " : ""}{d.closedToDeparture ? "CTD" : ""}</span>
                  </td>
                );
              })}
            </tr>
          ))}
          <tr className="total-row">
            <td className="sticky-col">Occupancy</td>
            {data.totals.map((x: any) => <td key={x.date}><b>{x.occupancyPercent}%</b><small>{x.available} left</small></td>)}
          </tr>
        </tbody>
      </table></div>
      <div className="panel-body legend">
        <span><i className="dot" style={{ background: "var(--success-light)", border: "1px solid var(--success)" }} />Plenty</span><span><i className="dot" style={{ background: "var(--warning-light)", border: "1px solid var(--warning)" }} />2 or fewer</span>
        <span><i className="dot" style={{ background: "var(--danger-light)", border: "1px solid var(--danger)" }} />Sold out</span><span>STOP = stop-sell · CTA/CTD = closed to arrival/departure · min = minimum stay</span>
      </div>
    </div>
  );
}

function RoomChart({ from, days }: { from: string; days: number }) {
  const { data, error } = useLoad<any>(`/calendar/room-chart?from=${from}&days=${days}`);
  if (!data) return <Loading error={error} />;
  const col = (d: string) => Math.round((Date.parse(d) - Date.parse(from)) / 86400000);
  const span = (start: string, end: string) => ({ start: Math.max(0, col(start)), end: Math.min(days, col(end)) });
  const cls: Record<string, string> = { checked_in: "bar-in", confirmed: "bar-res", checked_out: "bar-out" };
  return (
    <>
      <div className="panel">
        <div className="table-wrap">
          <div className="tape" style={{ gridTemplateColumns: `90px repeat(${days}, minmax(46px, 1fr))` }}>
            <div className="tape-head sticky-col" style={{ gridRow: 1, gridColumn: 1 }}>Room</div>
            {data.dates.map((d: string, j: number) => <div key={d} className={`tape-head ${weekend(d) ? "wkend" : ""}`} style={{ gridRow: 1, gridColumn: j + 2 }}><small>{dow(d)}</small> {md(d)}</div>)}
            {data.rooms.map((r: any, i: number) => {
              const row = i + 2;
              return [
                <div key={r.id} className="tape-room sticky-col" style={{ gridRow: row, gridColumn: 1 }}><b>{r.number}</b> <small className="muted">{r.roomTypeCode}</small></div>,
                ...data.dates.map((d: string, j: number) => <div key={r.id + d} className={`tape-cell ${weekend(d) ? "wkend" : ""}`} style={{ gridRow: row, gridColumn: j + 2 }} />),
                ...data.blocks.filter((b: any) => b.roomId === r.id).map((b: any) => {
                  const sp = span(b.startDate, b.endDate);
                  return sp.end > sp.start && <div key={b.id} className="tape-bar bar-ooo" style={{ gridRow: row, gridColumn: `${sp.start + 2} / ${sp.end + 2}` }} title={b.reason}>Out of order</div>;
                }),
                ...data.stays.filter((x: any) => x.roomId === r.id).map((x: any) => {
                  const sp = span(x.start, x.end);
                  return sp.end > sp.start && (
                    <a key={x.reservationId + x.start} href={`#/reservations/${x.reservationId}`} className={`tape-bar ${cls[x.status] ?? ""}`}
                      style={{ gridRow: row, gridColumn: `${sp.start + 2} / ${sp.end + 2}` }} title={`${x.guest} · ${x.conf} · ${x.start} → ${x.end}`}>{x.guest}</a>
                  );
                }),
              ];
            })}
          </div>
        </div>
        <div className="panel-body legend">
          <span><i className="dot" style={{ background: "var(--blue)" }} />In house</span><span><i className="dot" style={{ background: "#7b5cd6" }} />Reserved</span>
          <span><i className="dot" style={{ background: "#9aa6b8" }} />Checked out</span><span><i className="dot" style={{ background: "var(--red)" }} />Out of order</span>
        </div>
      </div>
      {data.unassigned.length > 0 && (
        <div className="panel" style={{ marginTop: 16 }}>
          <div className="panel-head"><h2>Not assigned to a room · {data.unassigned.length}</h2></div>
          <div className="table-wrap"><table className="data-table compact">
            <tbody>{data.unassigned.map((u: any) => (
              <tr key={u.reservationId} className="clickable" onClick={() => { window.location.hash = `#/reservations/${u.reservationId}`; }}>
                <td><b>{u.guest}</b></td><td>{u.roomTypeCode}</td><td>{u.start} → {u.end}</td><td>{u.conf}</td></tr>
            ))}</tbody>
          </table></div>
        </div>
      )}
    </>
  );
}

// ================================================================ Rates & restrictions calendar
export function RatesCalendar() {
  const { me, can } = useMe();
  const toast = useToast();
  const plans = useLoad<any[]>("/rate-plans");
  const [planId, setPlanId] = useState<string>("");
  const [from, setFrom] = useState(me.businessDate);
  const [days, setDays] = useState(14);
  const activePlan = planId || plans.data?.find((p) => p.code === "BAR")?.id || "";
  const cal = useLoad<any>(activePlan ? `/calendar/rates?from=${from}&days=${days}&ratePlanId=${activePlan}` : null);
  const [edit, setEdit] = useState<{ typeIds: string[]; from: string; to: string } | null>(null);

  if (!plans.data) return <Loading error={plans.error} />;
  return (
    <>
      <PageHead eyebrow="Revenue" title="Rates & Restrictions" sub="Change prices for any dates, and close dates to arrivals, set minimum stays or stop selling." />
      <div className="filterbar">
        <div className="field sm"><label>Rate code</label>
          <select style={{ minWidth: 300 }} value={activePlan} onChange={(e) => setPlanId(e.target.value)}>{plans.data.filter((p) => p.isActive).map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}</select>
        </div>
      </div>
      <DateNav from={from} setFrom={setFrom} days={days} setDays={setDays} />
      {!cal.data ? <Loading error={cal.error} /> : (
        <div className="panel">
          <div className="table-wrap"><table className="cal-table">
            <thead><tr><th className="sticky-col">Room type</th>{cal.data.dates.map((d: string) => <th key={d} className={weekend(d) ? "wkend" : ""}><small>{dow(d)}</small><br />{md(d)}</th>)}</tr></thead>
            <tbody>{cal.data.types.map((t: any) => (
              <tr key={t.id}>
                <td className="sticky-col"><b>{t.code}</b><small className="muted" style={{ display: "block" }}>standard {t.standardCents != null ? dollars(t.standardCents) : "not set"}</small></td>
                {t.days.map((d: any) => (
                  <td key={d.date} className={`${d.stopSell ? "cell-stop" : ""} ${weekend(d.date) ? "wkend" : ""} ${can("rate.edit") ? "clickable" : ""}`}
                    onClick={() => can("rate.edit") && setEdit({ typeIds: [t.id], from: d.date, to: d.date })}>
                    <b className={d.isOverride ? "override" : ""}>{d.priceCents != null ? dollars(d.priceCents).replace(".00", "") : "—"}</b>
                    <span className="flags">{d.stopSell ? "STOP " : ""}{d.minStay ? `min${d.minStay} ` : ""}{d.closedToArrival ? "CTA " : ""}{d.closedToDeparture ? "CTD" : ""}</span>
                  </td>
                ))}
              </tr>
            ))}</tbody>
          </table></div>
          <div className="panel-body legend"><span><b className="override">Bold orange</b> = special price for that date</span><span>Click a cell to change it, or use “Change many dates”.</span></div>
        </div>
      )}
      {can("rate.edit") && cal.data && (
        <BulkEdit key={JSON.stringify(edit)} planId={activePlan} planCode={cal.data.plan.code} parentCode={cal.data.plan.parentCode ?? null} types={cal.data.types} initial={edit ?? { typeIds: cal.data.types.map((t: any) => t.id), from, to: addDays(from, 6) }}
          onDone={(msg) => { toast(msg); setEdit(null); cal.reload(); }} onError={(m) => toast(m, "error")} />
      )}
    </>
  );
}

function BulkEdit({ planId, planCode, parentCode, types, initial, onDone, onError }: {
  planId: string; planCode: string; parentCode: string | null; types: any[]; initial: { typeIds: string[]; from: string; to: string };
  onDone: (msg: string) => void; onError: (m: string) => void;
}) {
  const [typeIds, setTypeIds] = useState<string[]>(initial.typeIds);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [weekdays, setWeekdays] = useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [price, setPrice] = useState("");
  const [r, setR] = useState({ minStay: "", closedToArrival: false, closedToDeparture: false, stopSell: false, allCodes: true });
  const [busy, setBusy] = useState(false);
  const body = () => ({ roomTypeIds: typeIds, from, to, weekdays: weekdays.length === 7 ? undefined : weekdays });

  const dialog = useDialog();
  const run = async (fn: () => Promise<any>, msg: string) => {
    if (!typeIds.length) return onError("Pick at least one room type");
    setBusy(true);
    try { const x = await fn(); onDone(`${msg} (${x.days} days)${x.unlinkedFrom ? `. ${planCode} now has its own prices and no longer follows ${x.unlinkedFrom}.` : ""}`); } catch (e: any) { onError(e.message); } finally { setBusy(false); }
  };
  /** Typing a price on a linked OTA rate cuts the link; ask first. */
  const okToUnlink = async () => !parentCode || dialog.confirm({
    title: `Give ${planCode} its own prices?`,
    message: <>{planCode} follows <b>{parentCode}</b> now. If you set a price here, {planCode} keeps today's prices as its own and <b>stops following {parentCode}</b>. Later changes to {parentCode} won't change {planCode}. You can link it again in Administration → Rates.</>,
    ok: `Set price and stop following ${parentCode}`,
  });

  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <div className="panel-head"><h2>Change many dates</h2><span>{planCode}</span></div>
      <div className="form-section">
        <div className="chk-row" style={{ marginBottom: 12 }}>
          {types.map((t) => <label key={t.id} className="check"><input type="checkbox" checked={typeIds.includes(t.id)} onChange={(e) => setTypeIds(e.target.checked ? [...typeIds, t.id] : typeIds.filter((x) => x !== t.id))} /> {t.code}</label>)}
        </div>
        <div className="form-grid cols-4">
          <Field label="From"><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To (including)"><input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></Field>
          <Field label="Only these days" wide>
            <div className="chk-row">{["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((l, i) => (
              <label key={l} className="check"><input type="checkbox" checked={weekdays.includes(i)} onChange={(e) => setWeekdays(e.target.checked ? [...weekdays, i].sort() : weekdays.filter((x) => x !== i))} /> {l}</label>
            ))}</div>
          </Field>
        </div>
      </div>
      <div className="form-section">
        <h3>Price per night</h3>
        {parentCode && <div className="info-box" style={{ marginBottom: 10 }}>{planCode} follows <b>{parentCode}</b> and changes when {parentCode} changes. Setting a price here gives {planCode} its own prices and stops that.</div>}
        <form className="with-btn" style={{ maxWidth: 520 }} onSubmit={async (e: FormEvent) => { e.preventDefault(); if (!price) return onError("Type a price"); if (!(await okToUnlink())) return; run(() => api("PUT", "/calendar/rates", { ratePlanId: planId, ...body(), amountCents: Math.round(Number(price) * 100) }), "Price set"); }}>
          <input type="number" min="0" step="0.01" placeholder="e.g. 89.00" value={price} onChange={(e) => setPrice(e.target.value)} />
          <button className="btn primary" disabled={busy}>Set price</button>
          {!parentCode && <button type="button" className="btn" disabled={busy} onClick={() => run(() => api("PUT", "/calendar/rates", { ratePlanId: planId, ...body(), amountCents: null }), "Back to standard price")}>Use standard price</button>}
        </form>
      </div>
      <div className="form-section">
        <h3>Restrictions <span>Leave all empty and save to clear them</span></h3>
        <div className="form-grid cols-4">
          <Field label="Minimum stay (nights)"><input type="number" min={1} max={365} value={r.minStay} onChange={(e) => setR({ ...r, minStay: e.target.value })} /></Field>
          <div className="chk-row" style={{ alignSelf: "end", gridColumn: "span 3" }}>
            <label className="check"><input type="checkbox" checked={r.closedToArrival} onChange={(e) => setR({ ...r, closedToArrival: e.target.checked })} /> Closed to arrival</label>
            <label className="check"><input type="checkbox" checked={r.closedToDeparture} onChange={(e) => setR({ ...r, closedToDeparture: e.target.checked })} /> Closed to departure</label>
            <label className="check"><input type="checkbox" checked={r.stopSell} onChange={(e) => setR({ ...r, stopSell: e.target.checked })} /> <b>Stop-sell</b></label>
            <label className="check"><input type="checkbox" checked={r.allCodes} onChange={(e) => setR({ ...r, allCodes: e.target.checked })} /> All rate codes</label>
          </div>
        </div>
        <div style={{ marginTop: 12 }}>
          <button className="btn primary" disabled={busy} onClick={() => run(() => api("PUT", "/calendar/restrictions", {
            ...body(), ratePlanId: r.allCodes ? null : planId, minStay: r.minStay ? Number(r.minStay) : null,
            closedToArrival: r.closedToArrival, closedToDeparture: r.closedToDeparture, stopSell: r.stopSell,
          }), "Restrictions saved")}>Save restrictions</button>
        </div>
      </div>
    </div>
  );
}
