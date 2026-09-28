/**
 * Revenue → Nearby hotels: prices of hotels within N miles (Google Hotels),
 * next to ours, night by night. Set up once: search area, "which one is my
 * hotel" (gives the location), radius, stars, and where to price vs. the market.
 */
import { useState } from "react";
import { MapPin, RefreshCw, Star } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const day = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

export function MarketPanel({ onChanged }: { onChanged: () => void }) {
  const { data, error, reload, setData } = useLoad<any>("/revenue/market");
  const settings = useLoad<any>("/admin-settings");
  const { can } = useMe();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!data || !settings.data) return <div className="panel" style={{ marginTop: 18 }}><Loading error={error ?? settings.error} /></div>;
  const rules = settings.data.revenue.values;
  const m = rules.market;
  const saveMarket = async (patch: object, msg = "Saved") => {
    try { await api("PUT", "/admin-settings/revenue", { ...rules, market: { ...m, ...patch } }); toast(msg); settings.reload(); reload(); onChanged(); }
    catch (e: any) { toast(e.message, "error"); }
  };
  const refresh = async () => {
    setBusy(true);
    try { setData(await api<any>("GET", "/revenue/market?refresh=1")); toast("Nearby prices updated"); onChanged(); }
    catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const showSetup = setup || data.setup;
  const night = data.nights?.find((n: any) => n.date === open);
  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div className="panel-head"><div><h2><MapPin size={18} style={{ verticalAlign: -3 }} /> Nearby hotels</h2>
        <span>{data.setup ? "Compare your price with hotels around you (Google Hotels)." : `Hotels within ${m.radiusMiles} miles${m.ownStars ? `, ${Math.max(1, m.ownStars - m.starsRange)}–${Math.min(5, m.ownStars + m.starsRange)} stars` : ""}. Price for 1 night, 2 adults, lowest rate shown on Google.`}</span></div>
        <span className="action-row">
          {!data.setup && can("rate.edit") && <button className="btn sm" disabled={busy || !data.ready} onClick={refresh}><RefreshCw size={14} /> {busy ? "Searching…" : "Refresh"}</button>}
          {can("settings.property") && <button className="btn sm" onClick={() => setSetup(!setup)}>{showSetup && !data.setup ? "Close setup" : "Setup"}</button>}
        </span>
      </div>
      {!data.ready && <div className="form-error" style={{ margin: "0 20px 12px" }}>Nearby prices aren't switched on for this server yet (SerpApi key). Ask OnePMS support.</div>}
      {showSetup && can("settings.property") && <MarketSetup m={m} candidates={data.candidates ?? []} onSave={saveMarket} />}

      {!data.setup && data.nights.length > 0 && (
        <SmartTable id="revenuemarket-1"><table className="data-table compact">
          <thead><tr><th>Night</th><th className="num">You ({data.rateCode} {data.baseRoomType})</th><th className="num">Nearby median</th><th className="num">Lowest – highest</th><th className="num">Hotels</th><th>You vs. market</th><th /></tr></thead>
          <tbody>{data.nights.map((n: any) => {
            const diff = n.ourCents != null && n.medianCents ? Math.round(((n.ourCents - n.medianCents) / n.medianCents) * 100) : null;
            return (
              <tr key={n.date} className={open === n.date ? "row-active" : ""}>
                <td><b>{day(n.date)}</b></td>
                <td className="num">{n.ourCents != null ? dollars(n.ourCents) : "—"}</td>
                <td className="num">{n.medianCents != null ? dollars(n.medianCents) : "—"}</td>
                <td className="num">{n.lowCents != null ? `${dollars(n.lowCents)} – ${dollars(n.highCents)}` : "—"}</td>
                <td className="num">{n.count}</td>
                <td>{diff == null ? "—" : <span className={`pill ${diff > 10 ? "orange" : diff < -10 ? "orange" : "green"}`}>{diff > 0 ? `${diff}% above` : diff < 0 ? `${-diff}% below` : "same"}</span>}</td>
                <td className="num"><button className="btn sm" onClick={() => setOpen(open === n.date ? null : n.date)}>{open === n.date ? "Hide" : "Hotels"}</button></td>
              </tr>
            );
          })}</tbody>
        </table></SmartTable>
      )}
      {night && (
        <div className="form-section">
          <h3>{day(night.date)}: {night.hotels.length} nearby hotel{night.hotels.length === 1 ? "" : "s"}</h3>
          <SmartTable id="revenuemarket-2"><table className="data-table compact">
            <thead><tr><th>Hotel</th><th className="num">Miles</th><th>Stars</th><th>Rating</th><th className="num">Price</th><th /></tr></thead>
            <tbody>{night.hotels.map((h: any) => (
              <tr key={h.token}>
                <td><b>{h.link ? <a href={h.link} target="_blank" rel="noopener noreferrer">{h.name}</a> : h.name}</b>{h.type && h.type !== "hotel" && <small className="muted" style={{ display: "block" }}>{h.type}</small>}</td>
                <td className="num">{h.distanceMiles ?? "—"}</td>
                <td>{h.hotelClass ? <span className="stars">{Array.from({ length: h.hotelClass }, (_, i) => <Star key={i} size={12} fill="currentColor" />)}</span> : "—"}</td>
                <td>{h.rating ? `${h.rating} (${h.reviews ?? 0})` : "—"}</td>
                <td className="num">{h.priceCents != null ? dollars(h.priceCents) : <span className="muted">sold out / no price</span>}</td>
                <td className="num">{can("settings.property") && <button className="btn sm" title="Leave this hotel out of the comparison" onClick={() => saveMarket({ excludedTokens: [...m.excludedTokens, h.token] }, `${h.name} left out`)}>Don't compare</button>}</td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
          {m.excludedTokens.length > 0 && can("settings.property") && <p className="hint">{m.excludedTokens.length} hotel{m.excludedTokens.length === 1 ? "" : "s"} left out. <a href="#/revenue" onClick={(e) => { e.preventDefault(); saveMarket({ excludedTokens: [] }, "All hotels compared again"); }}>Compare all again</a></p>}
        </div>
      )}
      {!data.setup && <p className="hint" style={{ padding: "0 20px 16px" }}>{m.enabled ? `Suggestions start from the nearby median ${m.positionPercent ? `${m.positionPercent > 0 ? "+" : ""}${m.positionPercent}% ` : ""}(${m.weightPercent}% market, ${100 - m.weightPercent}% your standard price), then how full you are.` : "Turn on \"Use nearby prices in suggestions\" in Setup to price by location."} Prices are kept for 12 hours.</p>}
    </div>
  );
}

function MarketSetup({ m, candidates, onSave }: { m: any; candidates: any[]; onSave: (patch: object, msg?: string) => void }) {
  const [f, setF] = useState<any>({ ...m, lat: m.lat ?? "", lng: m.lng ?? "", ownStars: m.ownStars ?? "" });
  const pickOwn = (token: string) => {
    const c = candidates.find((x) => x.token === token);
    setF({ ...f, ownToken: token || null, ...(c?.lat != null ? { lat: c.lat, lng: c.lng } : {}), ...(c?.hotelClass ? { ownStars: c.hotelClass } : {}) });
  };
  const num = (v: any) => (v === "" || v == null ? null : Number(v));
  return (
    <div className="form-section">
      <div className="form-grid">
        <Field label="Search area" hint={'Like you\'d type in Google, e.g. "hotels in Hazelwood, MO"'}><input value={f.query} onChange={(e) => setF({ ...f, query: e.target.value })} placeholder="hotels in Hazelwood, MO" /></Field>
        <Field label="Radius (miles)"><input type="number" min={1} max={50} value={f.radiusMiles} onChange={(e) => setF({ ...f, radiusMiles: Number(e.target.value) || 15 })} /></Field>
        <Field label="Which one is your hotel?" hint={candidates.length ? "Sets your location and stars." : "Save the search area, then pick here."}>
          <select value={f.ownToken ?? ""} onChange={(e) => pickOwn(e.target.value)} disabled={!candidates.length}>
            <option value="">{candidates.length ? "Pick your hotel" : "Search first"}</option>
            {candidates.map((c) => <option key={c.token} value={c.token}>{c.name}{c.hotelClass ? ` · ${c.hotelClass}★` : ""}</option>)}
          </select>
        </Field>
        <Field label="Your stars"><select value={f.ownStars} onChange={(e) => setF({ ...f, ownStars: e.target.value })}><option value="">Compare all</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} star{n === 1 ? "" : "s"}</option>)}</select></Field>
        <Field label="Stars either side"><select value={f.starsRange} onChange={(e) => setF({ ...f, starsRange: Number(e.target.value) })}>{[0, 1, 2].map((n) => <option key={n} value={n}>±{n}</option>)}</select></Field>
        <Field label="Latitude" hint="Filled when you pick your hotel."><input inputMode="decimal" value={f.lat} onChange={(e) => setF({ ...f, lat: e.target.value })} /></Field>
        <Field label="Longitude"><input inputMode="decimal" value={f.lng} onChange={(e) => setF({ ...f, lng: e.target.value })} /></Field>
        <Field label="Nights to compare" hint="Each night = 1 search."><input type="number" min={1} max={30} value={f.nightsAhead} onChange={(e) => setF({ ...f, nightsAhead: Number(e.target.value) || 14 })} /></Field>
        <Field label="Your price vs. nearby (%)" hint="−5 = 5% below the median"><input type="number" min={-50} max={50} value={f.positionPercent} onChange={(e) => setF({ ...f, positionPercent: Number(e.target.value) || 0 })} /></Field>
        <Field label="Follow the market (%)" hint="100 = only nearby prices; 0 = only yours"><input type="number" min={0} max={100} value={f.weightPercent} onChange={(e) => setF({ ...f, weightPercent: Number(e.target.value) })} /></Field>
      </div>
      <label className="check" style={{ marginTop: 10 }}><input type="checkbox" checked={!!f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Use nearby prices in price suggestions</label>
      <button className="btn primary" style={{ marginTop: 12 }} disabled={f.query.trim().length < 3} onClick={() => onSave({
        query: f.query.trim(), radiusMiles: f.radiusMiles, ownToken: f.ownToken || null, lat: num(f.lat), lng: num(f.lng), ownStars: num(f.ownStars), starsRange: f.starsRange,
        nightsAhead: f.nightsAhead, positionPercent: f.positionPercent, weightPercent: f.weightPercent, enabled: !!f.enabled,
      }, "Nearby hotel settings saved")}>Save</button>
    </div>
  );
}
