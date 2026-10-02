/**
 * Emergency mode: who is in the building right now, for a fire or evacuation.
 * Big, high-contrast and printable. The last copy is cached in this browser, so
 * if the network drops the list still shows (with an "as of …" warning).
 */
import { useEffect, useState } from "react";
import { Printer, RefreshCw, Siren, Accessibility, WifiOff } from "lucide-react";
import { api } from "../api";
import { Loading } from "../ui";

const CACHE_KEY = "onepms.emergency";
const readCache = (): any | null => { try { const v = localStorage.getItem(CACHE_KEY); return v ? JSON.parse(v) : null; } catch { return null; } };
const writeCache = (d: any) => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(d)); } catch { /* private window / blocked */ } };
const clock = (d: string) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function Emergency() {
  const [data, setData] = useState<any | null>(null);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true); setError(null);
    try {
      const d = await api<any>("GET", "/emergency");
      setData(d); setStale(false); writeCache(d);
    } catch (e: any) {
      const cached = readCache();
      if (cached) { setData(cached); setStale(true); }
      else setError(e.message);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);

  if (!data) return <Loading error={error} />;
  const byFloor = new Map<string, any[]>();
  for (const r of data.rooms) { const k = r.floor == null ? "—" : String(r.floor); (byFloor.get(k) ?? byFloor.set(k, []).get(k)!).push(r); }
  const floors = [...byFloor.keys()].sort((a, b) => (a === "—" ? 1 : b === "—" ? -1 : Number(a) - Number(b)));

  return (
    <div className="emergency">
      <div className="emergency-head no-print" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <h1 style={{ display: "flex", alignItems: "center", gap: 8, margin: 0 }}><Siren /> Emergency — who's in the building</h1>
        <div className="action-row">
          <button className="btn" onClick={load} disabled={loading}><RefreshCw size={16} /> {loading ? "Refreshing…" : "Refresh"}</button>
          <button className="btn primary" onClick={() => window.print()}><Printer size={16} /> Print</button>
        </div>
      </div>

      {stale && <div className="form-error" style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}><WifiOff size={16} /> Can't reach the server — showing the last saved copy from <b>{clock(data.generatedAt)}</b>. Refresh when you're back online.</div>}

      <div className="emergency-banner" style={{ background: "var(--surface-2, #f5f5f5)", borderRadius: 12, padding: "14px 18px", marginBottom: 16 }}>
        <div style={{ fontSize: 22, fontWeight: 700 }}>{data.hotel.name}</div>
        <div style={{ display: "flex", gap: 24, marginTop: 8, flexWrap: "wrap", fontSize: 18 }}>
          <span><b style={{ fontSize: 28 }}>{data.totals.occupiedRooms}</b> rooms occupied</span>
          <span><b style={{ fontSize: 28 }}>{data.totals.guests}</b> guests</span>
          <span style={{ color: data.totals.accessibleOccupied ? "var(--danger, #c0392b)" : undefined }}><Accessibility size={18} style={{ verticalAlign: "-3px" }} /> <b style={{ fontSize: 28 }}>{data.totals.accessibleOccupied}</b> accessible-room guests</span>
        </div>
        <div className="muted" style={{ marginTop: 6 }}>As of {clock(data.generatedAt)}. Checked-in guests with an assigned room.</div>
      </div>

      {!data.rooms.length ? <div className="empty-note">No checked-in guests right now.</div> : floors.map((fl) => (
        <div key={fl} style={{ marginBottom: 18 }}>
          <h2 style={{ margin: "0 0 6px" }}>{fl === "—" ? "No floor set" : `Floor ${fl}`}</h2>
          <table className="data-table" style={{ fontSize: 16 }}>
            <thead><tr><th>Room</th><th>Guest</th><th>People</th><th>Room type</th><th>Since</th></tr></thead>
            <tbody>{byFloor.get(fl)!.map((r, i) => (
              <tr key={i} style={r.accessible ? { fontWeight: 700 } : undefined}>
                <td style={{ fontSize: 20, fontWeight: 700 }}>{r.room}{r.accessible && <Accessibility size={16} style={{ marginLeft: 6, verticalAlign: "-2px", color: "var(--danger, #c0392b)" }} />}</td>
                <td>{r.guest || <span className="muted">—</span>}</td>
                <td>{r.occupants}</td>
                <td className="muted">{r.type}</td>
                <td className="muted">{r.since ? clock(r.since) : ""}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ))}
    </div>
  );
}
