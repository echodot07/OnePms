/**
 * Public hotel page + booking engine, at /h/<slug>. No sign-in.
 * Search dates → pick a room → guest details + card (Shift4.js) → confirmed.
 * The card is turned into a token by Shift4.js in the browser; OnePMS only gets the token.
 */
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../fonts.css";
import "./book.css";

declare global { interface Window { Shift4?: (key: string) => any } }

const slug = decodeURIComponent(location.pathname.split("/")[2] ?? "");
const API = `/api/public/hotels/${encodeURIComponent(slug)}`;
const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const nice = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const time = (t: string | null) => { if (!t) return ""; const [h, m] = t.split(":").map(Number); return `${((h! + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h! < 12 ? "AM" : "PM"}`; };

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(API + path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? "Something went wrong. Please try again.");
  return body as T;
}

function loadShift4(): Promise<void> {
  if (window.Shift4) return Promise.resolve();
  return new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = "https://js.dev.shift4.com/shift4.js"; // Shift4 says: always load from here, never bundle
    s.onload = () => ok(); s.onerror = () => fail(new Error("The card form couldn't load. Check your connection."));
    document.head.appendChild(s);
  });
}

function Page() {
  const [hotel, setHotel] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [search, setSearch] = useState({ arrival: "", departure: "", adults: 2, children: 0 });
  const [results, setResults] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [pick, setPick] = useState<any>(null);
  const [done, setDone] = useState<any>(null);

  useEffect(() => {
    call<any>("").then((h) => {
      setHotel(h); document.title = `${h.name} · Book direct`;
      document.documentElement.style.setProperty("--accent", h.accentColor);
      const a = h.booking.firstArrival; setSearch((s) => ({ ...s, arrival: a, departure: addDays(a, 1) }));
    }).catch((e) => setErr(e.message));
  }, []);

  const find = async () => {
    setLoading(true); setResults(null); setPick(null);
    try { setResults(await call(`/availability?arrival=${search.arrival}&departure=${search.departure}&adults=${search.adults}&children=${search.children}`)); }
    catch (e: any) { setResults({ error: e.message }); } finally { setLoading(false); }
  };

  if (err) return <div className="bk-empty"><h1>Not found</h1><p>{err}</p></div>;
  if (!hotel) return <div className="bk-empty"><p>Loading…</p></div>;
  const b = hotel.booking;
  const types = new Map(hotel.roomTypes.map((t: any) => [t.id, t]));

  if (done) return (
    <div className="bk-wrap"><div className="bk-card bk-done">
      <div className="bk-check">✓</div>
      <h1>You're booked!</h1>
      <p>Confirmation number <b className="bk-conf">{done.confirmationNumber}</b></p>
      <p>{done.room} · {nice(done.arrival)} → {nice(done.departure)}</p>
      <p>Total {usd(done.totalCents)} (taxes included){done.cardSaved ? ". Your card is saved to guarantee the stay; the hotel charges it by its policy." : "."}</p>
      <p className="bk-muted">We emailed you a copy. Questions? {hotel.phone ? <>Call <a href={`tel:${hotel.phone}`}>{hotel.phone}</a>.</> : "Contact the hotel."}</p>
    </div></div>
  );

  return (
    <>
      <header className="bk-hero" style={hotel.hero ? { backgroundImage: `linear-gradient(rgba(10,15,30,.35), rgba(10,15,30,.65)), url(${hotel.hero})` } : undefined}>
        <div className="bk-wrap">
          <p className="bk-eyebrow">{[hotel.city, hotel.region].filter(Boolean).join(", ")}</p>
          <h1>{hotel.name}</h1>
          {hotel.headline && <p className="bk-lead">{hotel.headline}</p>}
          <div className="bk-search">
            <label>Check-in<input type="date" min={b.firstArrival} value={search.arrival} onChange={(e) => setSearch({ ...search, arrival: e.target.value, departure: search.departure > e.target.value ? search.departure : addDays(e.target.value, 1) })} /></label>
            <label>Check-out<input type="date" min={search.arrival ? addDays(search.arrival, 1) : undefined} max={search.arrival ? addDays(search.arrival, b.maxNights) : undefined} value={search.departure} onChange={(e) => setSearch({ ...search, departure: e.target.value })} /></label>
            <label>Adults<select value={search.adults} onChange={(e) => setSearch({ ...search, adults: Number(e.target.value) })}>{Array.from({ length: b.maxAdults }, (_, i) => i + 1).map((n) => <option key={n}>{n}</option>)}</select></label>
            <label>Children<select value={search.children} onChange={(e) => setSearch({ ...search, children: Number(e.target.value) })}>{[0, 1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></label>
            <button className="bk-btn" disabled={!b.enabled || loading || !search.arrival || !search.departure} onClick={find}>{loading ? "Searching…" : "Check availability"}</button>
          </div>
          {!b.enabled && <p className="bk-note">{b.unavailableReason}</p>}
        </div>
      </header>

      <main className="bk-wrap">
        {results && (
          <section className="bk-section">
            {results.error ? <div className="bk-alert">{results.error}</div> : !results.rooms.length ? <div className="bk-alert">No rooms available for those dates. Try other dates{hotel.phone ? <> or call <a href={`tel:${hotel.phone}`}>{hotel.phone}</a></> : ""}.</div> : (
              <>
                <h2>{results.rooms.length} room{results.rooms.length === 1 ? "" : "s"} for {results.nights} night{results.nights === 1 ? "" : "s"}</h2>
                <div className="bk-rooms">{results.rooms.map((r: any) => {
                  const t: any = types.get(r.roomTypeId) ?? {};
                  return (
                    <article key={r.roomTypeId} className={`bk-room ${pick?.roomTypeId === r.roomTypeId ? "on" : ""}`}>
                      {t.image && <img src={t.image} alt={r.name} loading="lazy" />}
                      <div className="bk-room-body">
                        <h3>{r.name}</h3>
                        {t.description && <p className="bk-muted">{t.description}</p>}
                        <p className="bk-muted">Up to {t.maxOccupancy} guests{t.isAccessible ? " · Accessible" : ""}{r.left <= 3 ? ` · Only ${r.left} left` : ""}</p>
                        <div className="bk-price"><b>{usd(r.totalCents)}</b><span>total with {usd(r.taxCents)} tax · {usd(Math.round(r.roomCents / results.nights))}/night avg</span></div>
                        <button className="bk-btn" onClick={() => { setPick(r); setTimeout(() => document.getElementById("checkout")?.scrollIntoView({ behavior: "smooth" }), 50); }}>Select</button>
                      </div>
                    </article>
                  );
                })}</div>
              </>
            )}
          </section>
        )}
        {pick && <Checkout hotel={hotel} search={search} pick={pick} nights={results.nights} onDone={setDone} onRepick={find} />}

        {hotel.gallery.length > 0 && <section className="bk-section"><div className="bk-gallery">{hotel.gallery.map((g: any) => <img key={g.url} src={g.url} alt={g.caption ?? hotel.name} loading="lazy" />)}</div></section>}
        <section className="bk-section bk-info">
          {hotel.about && <div><h2>About</h2><p className="bk-pre">{hotel.about}</p></div>}
          {hotel.amenities.length > 0 && <div><h2>Amenities</h2><ul className="bk-amen">{hotel.amenities.map((a: string) => <li key={a}>{a}</li>)}</ul></div>}
          <div><h2>Good to know</h2>
            <p>Check-in from {time(hotel.checkInTime) || "3:00 PM"} · Check-out by {time(hotel.checkOutTime) || "11:00 AM"}</p>
            {hotel.policies && <p className="bk-pre bk-muted">{hotel.policies}</p>}
          </div>
          <div><h2>Contact</h2>
            {hotel.address && <p>{hotel.address}</p>}
            {hotel.phone && <p><a href={`tel:${hotel.phone}`}>{hotel.phone}</a></p>}
            {hotel.email && <p><a href={`mailto:${hotel.email}`}>{hotel.email}</a></p>}
          </div>
        </section>
      </main>
      <footer className="bk-foot">Book direct with {hotel.name} · Powered by OnePMS</footer>
    </>
  );
}

function Checkout({ hotel, search, pick, nights, onDone, onRepick }: { hotel: any; search: any; pick: any; nights: number; onDone: (d: any) => void; onRepick: () => void }) {
  const [g, setG] = useState({ firstName: "", lastName: "", email: "", phone: "", requests: "", agree: false });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [cardReady, setCardReady] = useState(false);
  const shift4 = useRef<any>(null), group = useRef<any>(null);
  const needCard = hotel.booking.cardRequired;

  useEffect(() => {
    if (!needCard || !hotel.booking.shift4PublicKey) return;
    let alive = true;
    loadShift4().then(() => {
      if (!alive || !window.Shift4) return;
      shift4.current = window.Shift4(hotel.booking.shift4PublicKey);
      group.current = shift4.current.createComponentGroup().automount("#card-fields");
      setCardReady(true);
    }).catch((e) => setMsg(e.message));
    return () => { alive = false; };
  }, [needCard, hotel.booking.shift4PublicKey]);

  const book = async () => {
    setMsg(null);
    if (!g.firstName.trim() || !g.lastName.trim()) return setMsg("Enter your first and last name.");
    if (!/^\S+@\S+\.\S+$/.test(g.email)) return setMsg("Enter a valid email so we can send your confirmation.");
    if (g.phone.replace(/\D/g, "").length < 7) return setMsg("Enter a phone number.");
    if (!g.agree) return setMsg("Please agree to the hotel's policies.");
    setBusy(true);
    try {
      let cardToken: string | undefined;
      if (needCard) {
        if (!shift4.current || !group.current) throw new Error("The card form isn't ready yet.");
        const token = await shift4.current.createToken(group.current).catch((e: any) => { throw new Error(e?.message ?? "Check the card details."); });
        cardToken = token?.id;
        if (!cardToken) throw new Error("Check the card details.");
      }
      const r = await call<any>("/book", { method: "POST", body: JSON.stringify({
        arrival: search.arrival, departure: search.departure, roomTypeId: pick.roomTypeId, ratePlanId: pick.ratePlanId, adults: search.adults, children: search.children,
        guest: { firstName: g.firstName, lastName: g.lastName, email: g.email, phone: g.phone }, specialRequests: g.requests || undefined,
        cardToken, expectedTotalCents: pick.totalCents, acceptPolicies: true,
      }) });
      onDone(r); window.scrollTo({ top: 0 });
    } catch (e: any) {
      setMsg(e.message);
      if (/price changed|just booked/i.test(e.message)) onRepick();
    } finally { setBusy(false); }
  };

  return (
    <section id="checkout" className="bk-section bk-card">
      <h2>Your booking</h2>
      <p className="bk-summary"><b>{pick.name}</b> · {nice(search.arrival)} → {nice(search.departure)} · {nights} night{nights === 1 ? "" : "s"} · {search.adults} adult{search.adults === 1 ? "" : "s"}{search.children ? `, ${search.children} child${search.children === 1 ? "" : "ren"}` : ""}</p>
      <table className="bk-lines"><tbody>
        {pick.nightly.map((n: any) => <tr key={n.date}><td>{nice(n.date)}</td><td>{usd(n.cents)}</td></tr>)}
        <tr><td>Taxes</td><td>{usd(pick.taxCents)}</td></tr>
        <tr className="bk-total"><td>Total</td><td>{usd(pick.totalCents)}</td></tr>
      </tbody></table>
      <div className="bk-form">
        <label>First name<input autoComplete="given-name" value={g.firstName} onChange={(e) => setG({ ...g, firstName: e.target.value })} /></label>
        <label>Last name<input autoComplete="family-name" value={g.lastName} onChange={(e) => setG({ ...g, lastName: e.target.value })} /></label>
        <label>Email<input type="email" autoComplete="email" value={g.email} onChange={(e) => setG({ ...g, email: e.target.value })} /></label>
        <label>Phone<input type="tel" autoComplete="tel" value={g.phone} onChange={(e) => setG({ ...g, phone: e.target.value })} /></label>
        <label className="wide">Special requests (optional)<textarea rows={2} value={g.requests} onChange={(e) => setG({ ...g, requests: e.target.value })} /></label>
      </div>
      {needCard && (
        <div className="bk-cardbox">
          <p><b>Card to guarantee your booking</b><br /><span className="bk-muted">Nothing is charged now unless the hotel's policy says so. Your card is saved securely by Shift4; the hotel never sees the full number.</span></p>
          <div id="card-fields" className="bk-card-fields">
            <div className="bk-cf wide"><span>Card number</span><div data-shift4="number" /></div>
            <div className="bk-cf"><span>Expiry</span><div data-shift4="expiry" /></div>
            <div className="bk-cf"><span>CVC</span><div data-shift4="cvc" /></div>
          </div>
          {!cardReady && <p className="bk-muted">Loading secure card form…</p>}
        </div>
      )}
      <label className="bk-agree"><input type="checkbox" checked={g.agree} onChange={(e) => setG({ ...g, agree: e.target.checked })} /> I agree to the hotel's policies{hotel.policies ? " (below)" : ""}.</label>
      {msg && <div className="bk-alert">{msg}</div>}
      <button className="bk-btn big" disabled={busy || (needCard && !cardReady)} onClick={book}>{busy ? "Booking…" : `Book now · ${usd(pick.totalCents)}`}</button>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Page /></StrictMode>);
