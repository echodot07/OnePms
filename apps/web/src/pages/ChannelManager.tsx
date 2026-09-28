/**
 * Channel Manager: where the hotel sells, through SHR Windsurfer.
 * SHR passes prices, availability and restrictions to Expedia, Booking.com
 * and Google, and sends their bookings back as reservations.
 */
import { useState } from "react";
import { CheckCircle2, CircleAlert, RefreshCw } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, Sheet, useDialog, useLoad, useToast } from "../ui";
import { DirectConnections } from "./OtaDirect";
import { ChannelLogo } from "./ChannelLogo";
import { SmartTable } from "../smartTable";

const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
const day = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const CH: Record<string, string> = { expedia: "Expedia", booking_com: "Booking.com", google: "Google", shr_brand: "Brand / call center", gds: "GDS" };
const STATUS: Record<string, [string, string]> = { confirmed: ["Confirmed", "green"], checked_in: ["In house", "green"], checked_out: ["Checked out", ""], cancelled: ["Cancelled", "red"], no_show: ["No-show", "orange"] };
const MSG: Record<string, [string, string]> = { succeeded: ["Sent", "green"], queued: ["Waiting", "orange"], processing: ["Sending", "orange"], failed_retrying: ["Retrying", "orange"], dead_letter: ["Failed", "red"] };
const pill = (m: Record<string, [string, string]>, v: string) => <span className={`pill ${m[v]?.[1] ?? ""}`}>{m[v]?.[0] ?? v}</span>;
const adj = (r: any) => {
  if (!r.parentCode) return "Own price";
  const parts = [r.derivedPercent ? `${r.derivedPercent > 0 ? "+" : ""}${r.derivedPercent}%` : "", r.derivedAmountCents ? `${r.derivedAmountCents > 0 ? "+" : "−"}${dollars(Math.abs(r.derivedAmountCents))}` : ""].filter(Boolean);
  return `${r.parentCode}${parts.length ? ` ${parts.join(" ")}` : " (same)"}`;
};

export function ChannelManager() {
  const [roomTypeId, setRoomTypeId] = useState("");
  const { data, error, reload } = useLoad<any>(`/channel-manager?days=14${roomTypeId ? `&roomTypeId=${roomTypeId}` : ""}`);
  const dialog = useDialog();
  const toast = useToast();
  const [stop, setStop] = useState<any>(null);
  if (!data) return <Loading error={error} />;
  const shr = data.shr;
  const resync = async () => {
    if (!(await dialog.confirm({ title: "Send everything to SHR again?", message: "All prices, availability and restrictions for the next year are queued for SHR. Use this after big changes or if a channel looks wrong.", ok: "Send all" }))) return;
    try { const r = await api<{ queued: number }>("POST", "/integrations/shr/resync", {}); toast(`${r.queued} updates queued for SHR`); reload(); } catch (e: any) { toast(e.message, "error"); }
  };
  return (
    <>
      <PageHead eyebrow="Distribution" title="Channel Manager" sub="Where you sell. SHR Windsurfer passes your prices, availability and restrictions to each site and sends their bookings back."
        actions={<span className="action-row">
          <button className="btn" onClick={reload}><RefreshCw size={16} /> Refresh</button>
          {data.can.resync && <button className="btn primary" onClick={resync}>Send everything to SHR</button>}
        </span>} />

      <div className={`info-box ${shr.connected ? "" : "warn-box"}`} style={{ marginBottom: 16 }}>
        {shr.connected ? <CheckCircle2 size={16} /> : <CircleAlert size={16} />} <b>SHR Windsurfer: {shr.connected ? "connected" : "not connected"}</b>{" "}
        <span className="pill">{String(shr.environment).toUpperCase()}</span> {shr.note}
        <div className="muted" style={{ marginTop: 6 }}>
          Waiting to send: <b>{shr.waiting}</b> · Failed: <b>{shr.failed}</b> · Last sent: {when(shr.lastSentAt)} · Last booking from SHR: {when(shr.lastInboundAt)} · Full check every 5 min{shr.lastCheckAt ? ` (last ${when(shr.lastCheckAt)})` : shr.connected ? "" : " once SHR is on"} · <a href="#/settings/shr">SHR settings, mappings &amp; errors</a>
        </div>
      </div>

      <div className="channel-grid">
        {data.channels.map((c: any) => (
          <div className="panel ch-card" key={c.code}>
            <div className="ch-head">
              <ChannelLogo code={c.code} size={44} />
              <div className="ch-title"><h2>{c.name}</h2><p>{c.note}</p></div>
              {c.stopSell ? <span className="pill red">Stopped {c.stopSell.nights} night{c.stopSell.nights === 1 ? "" : "s"}</span> : <span className={`pill ${shr.connected ? "green" : ""}`}>{shr.connected ? "Selling" : "Waiting for SHR"}</span>}
            </div>
            <div className="form-section">
              <div className="ch-kpis" aria-label="Last 30 days">
                <div className="wide"><small>Revenue · 30 days</small><b>{dollars(c.last30.revenueCents)}</b></div>
                <div><small>Bookings</small><b>{c.last30.booked}</b></div>
                <div><small>Nights</small><b>{c.last30.roomNights}</b></div>
                <div><small>Cancelled</small><b>{c.last30.cancelled}</b></div>
                <div><small>Arriving</small><b>{c.upcomingArrivals}</b></div>
              </div>
              <table className="data-table compact" style={{ marginTop: 12 }}>
                <thead><tr><th>Rate code</th><th>Price rule</th><th className="num">{data.parity.roomType?.code ?? ""}</th></tr></thead>
                <tbody>{c.rates.map((r: any) => <tr key={r.id}><td>{r.code}<small className="muted" style={{ display: "block" }}>{r.name}</small></td><td>{adj(r)}</td><td className="num">{r.priceCents != null ? dollars(r.priceCents) : "—"}</td></tr>)}</tbody>
              </table>
              {c.missingRates.length > 0 && <p className="hint">Missing rate codes: {c.missingRates.join(", ")}</p>}
              {c.stopSell && <p className="hint">Stopped {c.stopSell.from === c.stopSell.to ? day(c.stopSell.from) : `${day(c.stopSell.from)} – ${day(c.stopSell.to)}`}</p>}
              <div className="action-row" style={{ marginTop: 10 }}>
                <a className="btn sm" href="#/rates">Edit prices</a>
                {c.closable && data.can.edit && <button className="btn sm" onClick={() => setStop({ code: c.code, name: c.name, stop: true, from: data.businessDate, to: data.businessDate })}>Stop selling…</button>}
                {c.closable && data.can.edit && c.stopSell && <button className="btn sm" onClick={() => setStop({ code: c.code, name: c.name, stop: false, from: c.stopSell.from < data.businessDate ? data.businessDate : c.stopSell.from, to: c.stopSell.to })}>Reopen…</button>}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="panel" style={{ margin: "18px 0" }}>
        <div className="panel-head"><div><h2>Price comparison, next 14 nights</h2><span>Your rate (BAR) and what each site gets. Red = stopped that night.</span></div>
          <select value={data.parity.roomType?.id ?? ""} onChange={(e) => setRoomTypeId(e.target.value)} aria-label="Room type">{data.parity.roomTypes.map((t: any) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}</select>
        </div>
        {!data.parity.roomType ? <div className="empty-note">Add room types and rates first.</div> : (
          <div className="table-wrap"><table className="data-table compact">
            <thead><tr><th>Rate</th>{data.parity.days.map((d: any) => <th key={d.date} className="num">{day(d.date)}</th>)}</tr></thead>
            <tbody>{data.parity.codes.map((c: any) => (
              <tr key={c.code}><td><b>{c.code}</b></td>{data.parity.days.map((d: any) => <td key={d.date} className="num" style={d.stopped[c.code] ? { color: "var(--danger)", textDecoration: "line-through" } : undefined}>{d.prices[c.code] != null ? dollars(d.prices[c.code]) : "—"}</td>)}</tr>
            ))}</tbody>
          </table></div>
        )}
      </div>

      <div className="two-col">
        <div className="panel">
          <div className="panel-head"><div><h2>Latest channel bookings</h2><span>Arrive from SHR as reservations automatically.</span></div></div>
          {!data.recent.length ? <div className="empty-note">No channel bookings yet.</div> : (
            <SmartTable id="channelmanager-1"><table className="data-table compact">
              <thead><tr><th>Booked</th><th>Channel</th><th>Guest</th><th>Stay</th><th>Status</th></tr></thead>
              <tbody>{data.recent.map((r: any) => (
                <tr key={r.id}><td>{when(r.createdAt)}</td><td><span className="ch-inline"><ChannelLogo code={r.channel} size={22} /><span>{CH[r.channel] ?? r.channel}{r.otaConfirmation && <small className="muted" style={{ display: "block" }}>#{r.otaConfirmation}</small>}</span></span></td>
                  <td><a href={`#/reservations/${r.id}`}>{r.guest}</a><small className="muted" style={{ display: "block" }}>{r.conf}</small></td><td>{day(r.arrival)} → {day(r.departure)}</td><td>{pill(STATUS, r.status)}</td></tr>
              ))}</tbody>
            </table></SmartTable>
          )}
        </div>
        <div className="panel">
          <div className="panel-head"><div><h2>Updates sent to SHR</h2><span>Prices, availability and restrictions.</span></div></div>
          {!data.outbound.length ? <div className="empty-note">Nothing sent yet.</div> : (
            <SmartTable id="channelmanager-2"><table className="data-table compact">
              <thead><tr><th>Time</th><th>Update</th><th>Status</th></tr></thead>
              <tbody>{data.outbound.map((m: any) => (
                <tr key={m.id}><td>{when(m.createdAt)}</td><td>{m.type === "ari_rate" ? "Prices" : m.type === "ari_avail" ? "Availability" : m.type === "ari_restriction" ? "Restrictions" : m.type}</td>
                  <td>{pill(MSG, m.status)}{m.lastError && <small className="muted" style={{ display: "block" }}>{m.lastError}</small>}</td></tr>
              ))}</tbody>
            </table></SmartTable>
          )}
        </div>
      </div>

      <DirectConnections />

      <Sheet open={!!stop} onClose={() => setStop(null)}>{stop && (
        <div className="sheet-form">
          <h2>{stop.stop ? `Stop selling on ${stop.name}` : `Reopen ${stop.name}`}</h2>
          <p className="muted">{stop.stop ? `Guests can't book these nights on ${stop.name}. Your other channels and front desk keep selling. Minimum stays and other restrictions are kept.` : `${stop.name} can sell these nights again.`}</p>
          <div className="shr-grid">
            <Field label="First night"><input type="date" min={data.businessDate} value={stop.from} onChange={(e) => setStop({ ...stop, from: e.target.value, to: stop.to < e.target.value ? e.target.value : stop.to })} /></Field>
            <Field label="Last night"><input type="date" min={stop.from} value={stop.to} onChange={(e) => setStop({ ...stop, to: e.target.value })} /></Field>
          </div>
          <div className="action-row" style={{ marginTop: 12 }}>
            <button className={`btn ${stop.stop ? "danger" : "primary"}`} onClick={async () => {
              try {
                const r = await api<{ nights: number }>("POST", `/channel-manager/channels/${stop.code}/stop-sell`, { from: stop.from, to: stop.to, stop: stop.stop });
                toast(`${stop.name} ${stop.stop ? "stopped" : "reopened"} for ${r.nights} night${r.nights === 1 ? "" : "s"}. Sent to SHR.`); setStop(null); reload();
              } catch (e: any) { toast(e.message, "error"); }
            }}>{stop.stop ? "Stop selling" : "Reopen"}</button>
            <button className="btn" onClick={() => setStop(null)}>Cancel</button>
          </div>
        </div>
      )}</Sheet>
    </>
  );
}
