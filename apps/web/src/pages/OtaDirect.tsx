/**
 * Channel Manager → Direct connections (preparing). Expedia / Booking.com
 * straight from OnePMS once OnePMS is an approved partner. Until then: map
 * rooms and rates, preview what would be sent, and run test bookings.
 */
import { useState } from "react";
import { CheckCircle2, Circle, ExternalLink, Eye, FlaskConical } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, Sheet, useDialog, useLoad, useMe, useToast } from "../ui";
import { ChannelLogo } from "./ChannelLogo";

const day = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

export function DirectConnections() {
  const { data, error, reload } = useLoad<any>("/ota-direct");
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [map, setMap] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  if (!data) return <Loading error={error} />;
  const edit = can("rate.edit");
  const setMode = async (c: any, mode: string) => {
    try { await api("PUT", `/ota-direct/${c.channel}`, { mode }); toast(mode === "test" ? `${c.name}: test mode on` : `${c.name}: off`); reload(); } catch (e: any) { toast(e.message, "error"); }
  };
  const testBooking = async (c: any) => {
    try { const r = await api<any>("POST", `/ota-direct/${c.channel}/test-booking`, {}); toast(`Test booking ${r.confirmationNumber} (${r.otaConfirmation}) created`); reload(); }
    catch (e: any) { toast(e.message, "error"); reload(); }
  };
  const clear = async (c: any) => {
    if (!(await dialog.confirm({ title: `Cancel ${c.name} test bookings?`, message: `${c.openTestBookings} TEST booking${c.openTestBookings === 1 ? "" : "s"} are cancelled and the rooms go back on sale.`, ok: "Cancel test bookings" }))) return;
    try { const r = await api<any>("POST", `/ota-direct/${c.channel}/clear-tests`, {}); toast(`${r.cancelled} cancelled`); reload(); } catch (e: any) { toast(e.message, "error"); }
  };
  const showPreview = async (c: any) => {
    try { setPreview({ c, data: await api<any>("GET", `/ota-direct/${c.channel}/preview?days=7`) }); } catch (e: any) { toast(e.message, "error"); }
  };
  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div className="panel-head"><div><h2>Direct connections (preparing)</h2><span>Expedia and Booking.com straight from OnePMS, without SHR. Only approved partners can connect, so nothing is sent yet. SHR keeps selling meanwhile.</span></div></div>
      <div className="channel-grid" style={{ padding: "0 20px 20px" }}>
        {data.channels.map((c: any) => (
          <div className="panel" key={c.channel} style={{ margin: 0 }}>
            <div className="ch-head">
              <ChannelLogo code={c.channel} size={40} />
              <div className="ch-title"><h2>{c.name}</h2><p>{c.otaHotelId ? `Hotel id ${c.otaHotelId}` : "Hotel id not set"}</p></div>
              <span className={`pill ${c.mode === "test" ? "orange" : ""}`}>{c.mode === "test" ? "Test mode" : "Off"}</span>
            </div>
            <div className="form-section">
              <ul className="ota-check">{c.checklist.map((x: any) => (
                <li key={x.key} className={x.done ? "done" : ""}>{x.done ? <CheckCircle2 size={15} /> : <Circle size={15} />}<span>{x.label}{x.note && <small className="muted" style={{ display: "block" }}>{x.note}</small>}</span></li>
              ))}</ul>
              {c.lastTestResult && <p className="hint">Last test: {c.lastTestResult}</p>}
              <div className="action-row" style={{ marginTop: 10, flexWrap: "wrap" }}>
                {edit && <button className="btn sm" onClick={() => setMap(c)}>Map rooms & rates</button>}
                <button className="btn sm" onClick={() => showPreview(c)}><Eye size={14} /> Preview updates</button>
                {edit && (c.mode === "test"
                  ? <><button className="btn sm primary" onClick={() => testBooking(c)}><FlaskConical size={14} /> Test booking</button><button className="btn sm" onClick={() => setMode(c, "off")}>Turn off</button></>
                  : <button className="btn sm" onClick={() => setMode(c, "test")}>Turn on test mode</button>)}
                {edit && c.openTestBookings > 0 && <button className="btn sm" onClick={() => clear(c)}>Cancel {c.openTestBookings} test booking{c.openTestBookings === 1 ? "" : "s"}</button>}
                <a className="btn sm" href={c.docs} target="_blank" rel="noopener"><ExternalLink size={14} /> Partner docs</a>
              </div>
            </div>
          </div>
        ))}
      </div>
      <Sheet open={!!map} wide onClose={() => setMap(null)}>{map && <MapForm c={map} types={data.roomTypes} plans={data.ratePlans} onDone={() => { setMap(null); reload(); }} />}</Sheet>
      <Sheet open={!!preview} wide onClose={() => setPreview(null)}>{preview && (
        <div className="sheet-form">
          <h2>{preview.c.name}: what would be sent</h2>
          <div className="info-box">{preview.data.note}</div>
          {preview.data.updates.map((u: any) => (
            <div key={u.otaRoomId} style={{ marginTop: 16 }}>
              <h3>{u.roomTypeCode} → {preview.c.name} room {u.otaRoomId}</h3>
              <div className="table-wrap"><table className="data-table compact">
                <thead><tr><th>What</th>{u.availability.map((a: any) => <th key={a.date} className="num">{day(a.date)}</th>)}</tr></thead>
                <tbody>
                  <tr><td>Rooms left</td>{u.availability.map((a: any) => <td key={a.date} className="num">{a.roomsLeft}</td>)}</tr>
                  {u.rates.map((r: any) => (
                    <tr key={r.otaRatePlanId}><td>{r.ratePlanCode} → {r.otaRatePlanId}</td>{r.nights.map((n: any) => (
                      <td key={n.date} className="num" style={n.stopSell ? { color: "var(--danger)", textDecoration: "line-through" } : undefined}>
                        {n.priceCents != null ? dollars(n.priceCents) : "—"}{n.minStay ? <small className="muted" style={{ display: "block" }}>min {n.minStay}</small> : null}
                        {n.closedToArrival ? <small className="muted" style={{ display: "block" }}>no arrival</small> : null}
                      </td>
                    ))}</tr>
                  ))}
                </tbody>
              </table></div>
            </div>
          ))}
        </div>
      )}</Sheet>
    </div>
  );
}

function MapForm({ c, types, plans, onDone }: { c: any; types: any[]; plans: any[]; onDone: () => void }) {
  const toast = useToast();
  const [hotelId, setHotelId] = useState(c.otaHotelId ?? "");
  const [rooms, setRooms] = useState<Record<string, string>>({ ...c.roomMap });
  const [rates, setRates] = useState<Record<string, string>>({ ...c.rateMap });
  const [busy, setBusy] = useState(false);
  const clean = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
  const save = async () => {
    setBusy(true);
    try { await api("PUT", `/ota-direct/${c.channel}`, { otaHotelId: hotelId.trim() || null, roomMap: clean(rooms), rateMap: clean(rates) }); toast("Mapping saved"); onDone(); }
    catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const suggested = plans.filter((p) => p.code.startsWith(c.channel === "expedia" ? "EXP-" : "BKG-"));
  return (
    <div className="sheet-form">
      <h2>{c.name}: map rooms & rates</h2>
      <p className="muted">Type the ids {c.name} uses (from their extranet or your partner account). Leave blank what you don't sell there.</p>
      <Field label={`${c.name} hotel id`}><input value={hotelId} onChange={(e) => setHotelId(e.target.value)} /></Field>
      <h3>Room types</h3>
      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>OnePMS room type</th><th>{c.name} room id</th></tr></thead>
        <tbody>{types.map((t) => <tr key={t.id}><td><b>{t.code}</b> <small className="muted">{t.name}</small></td><td><input className="cell-input" value={rooms[t.id] ?? ""} onChange={(e) => setRooms({ ...rooms, [t.id]: e.target.value })} /></td></tr>)}</tbody>
      </table></div>
      <h3>Rate codes</h3>
      {suggested.length > 0 && <p className="hint" style={{ marginTop: 0 }}>Tip: map your {suggested.map((p) => p.code).join(", ")} rates; they already follow your own prices.</p>}
      <div className="table-wrap"><table className="data-table compact">
        <thead><tr><th>OnePMS rate code</th><th>{c.name} rate plan id</th></tr></thead>
        <tbody>{plans.map((p) => <tr key={p.id}><td><b>{p.code}</b> <small className="muted">{p.name}</small></td><td><input className="cell-input" value={rates[p.id] ?? ""} onChange={(e) => setRates({ ...rates, [p.id]: e.target.value })} /></td></tr>)}</tbody>
      </table></div>
      <div className="action-row" style={{ marginTop: 14 }}>
        <button className="btn primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save mapping"}</button>
        <button className="btn" onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}
