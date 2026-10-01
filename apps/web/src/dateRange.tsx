/**
 * Start and end date for a report, with quick picks: this month, last
 * month, Q1–Q4 of any year (Q1 = Jan–Mar …) and this year. A range is at
 * most 4 quarters (one year): moving one end too far moves the other with it.
 */
import { CalendarRange } from "lucide-react";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (s: string) => new Date(s + "T00:00:00Z");
const addDays = (s: string, n: number) => { const d = utc(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
/** Last day allowed for a range starting on `from` (one year, inclusive). */
const yearAfter = (from: string) => { const d = utc(from); d.setUTCFullYear(d.getUTCFullYear() + 1); d.setUTCDate(d.getUTCDate() - 1); return iso(d); };
const yearBefore = (to: string) => { const d = utc(to); d.setUTCFullYear(d.getUTCFullYear() - 1); d.setUTCDate(d.getUTCDate() + 1); return iso(d); };
export const quarter = (year: number, q: 1 | 2 | 3 | 4) => {
  const start = iso(new Date(Date.UTC(year, (q - 1) * 3, 1)));
  const end = iso(new Date(Date.UTC(year, q * 3, 0)));
  return { from: start, to: end };
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function DateRange({ from, to, onChange, today }: { from: string; to: string; onChange: (from: string, to: string) => void; today: string }) {
  const year = Number(from.slice(0, 4));
  const years = Array.from({ length: 6 }, (_, i) => Number(today.slice(0, 4)) - i);
  const setFrom = (f: string) => { if (!f) return; onChange(f, to < f ? f : to > yearAfter(f) ? yearAfter(f) : to); };
  const setTo = (t: string) => { if (!t) return; onChange(from > t ? t : from < yearBefore(t) ? yearBefore(t) : from, t); };
  const month = (back: number) => {
    const d = utc(today.slice(0, 8) + "01"); d.setUTCMonth(d.getUTCMonth() - back);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    onChange(iso(d), back === 0 ? today : iso(end));
  };
  const days = Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000) + 1;
  return (
    <div className="date-range">
      <div className="dr-dates">
        <CalendarRange size={18} className="dr-ico" aria-hidden="true" />
        <div className="field sm"><label>Start date</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <span className="dr-arrow" aria-hidden="true">→</span>
        <div className="field sm"><label>End date</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        <span className="dr-days">{days} day{days === 1 ? "" : "s"}</span>
      </div>
      <div className="dr-quick">
        <button type="button" className="chip-btn" onClick={() => month(0)}>This month</button>
        <button type="button" className="chip-btn" onClick={() => month(1)}>Last month</button>
        <span className="dr-sep" />
        <select className="dr-year" value={year} onChange={(e) => { const y = Number(e.target.value); const q = Math.floor(utc(from).getUTCMonth() / 3) + 1; const r = quarter(y, q as 1); onChange(r.from, r.to); }} aria-label="Year">
          {[...new Set([year, ...years])].sort((a, b) => b - a).map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        {([1, 2, 3, 4] as const).map((q) => {
          const r = quarter(year, q);
          const on = r.from === from && r.to === to;
          return (
            <button key={q} type="button" className={`chip-btn ${on ? "on" : ""}`} onClick={() => onChange(r.from, r.to)} title={`${MONTHS[(q - 1) * 3]} 1 – ${MONTHS[q * 3 - 1]} ${r.to.slice(8)}, ${year}`}>
              Q{q} <small>{MONTHS[(q - 1) * 3]}–{MONTHS[q * 3 - 1]}</small>
            </button>
          );
        })}
        <button type="button" className={`chip-btn ${from === `${year}-01-01` && to === `${year}-12-31` ? "on" : ""}`} onClick={() => onChange(`${year}-01-01`, `${year}-12-31`)}>All 4 quarters</button>
      </div>
      <p className="dr-hint">Up to 4 quarters (one year) at a time.</p>
    </div>
  );
}

export { addDays as addDaysIso };
