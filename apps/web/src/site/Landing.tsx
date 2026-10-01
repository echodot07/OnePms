/**
 * Landing page. Everything here must be true today: features say "Live",
 * "Test mode" or "Coming", the demo is labelled sample data, and the numbers
 * in the stats strip are facts about how OnePMS works (not invented totals).
 */
import { useEffect, useRef, useState } from "react";
import {
  BedDouble, CalendarDays, Check, ChartColumn, CreditCard, FileSignature, Globe, KeyRound, LayoutDashboard, MoonStar,
  RefreshCcw, ShieldCheck, Sparkles, TrendingUp, Upload, X, ArrowRight, Play, Lock, History,
} from "lucide-react";
import { A, useSite } from "./main";

// ---------------------------------------------------------------- Demo (sample data)

type Mode = "busy" | "slow";
const SAMPLE = {
  busy: { occ: 96, adr: 128.4, rev: 9_244.8, arr: 31, dep: 27, inhouse: 69, dirty: 22, week: [62, 70, 74, 81, 93, 96, 88] },
  slow: { occ: 41, adr: 94.25, rev: 2_733.25, arr: 6, dep: 11, inhouse: 29, dirty: 9, week: [58, 41, 39, 44, 52, 67, 72] },
} as const;
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Counts up to the target (instantly when the visitor prefers less motion). */
function useCount(target: number, ms = 700) {
  const [v, setV] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    if (reduceMotion()) { setV(target); from.current = target; return; }
    const start = performance.now(), a = from.current;
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / ms), e = 1 - (1 - p) ** 3;
      setV(a + (target - a) * e);
      if (p < 1) raf = requestAnimationFrame(tick); else from.current = target;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}
const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 1000 ? 0 : 2 });

const ROOMS: { n: string; t: string; busy: string; slow: string }[] = [
  { n: "101", t: "King", busy: "occupied", slow: "clean" }, { n: "102", t: "Queen 2", busy: "occupied", slow: "occupied" },
  { n: "103", t: "King", busy: "dirty", slow: "clean" }, { n: "104", t: "Suite", busy: "reserved", slow: "clean" },
  { n: "105", t: "King", busy: "occupied", slow: "dirty" }, { n: "106", t: "Queen 2", busy: "occupied", slow: "clean" },
  { n: "201", t: "King", busy: "reserved", slow: "occupied" }, { n: "202", t: "Queen 2", busy: "occupied", slow: "clean" },
  { n: "203", t: "Suite", busy: "occupied", slow: "ooo" }, { n: "204", t: "King", busy: "dirty", slow: "clean" },
  { n: "205", t: "King", busy: "occupied", slow: "reserved" }, { n: "206", t: "Queen 2", busy: "ooo", slow: "clean" },
];
const STATUS: Record<string, [string, string]> = {
  clean: ["Vacant clean", "green"], occupied: ["Occupied", "blue"], reserved: ["Arriving", "amber"], dirty: ["Dirty", "red"], ooo: ["Out of order", "purple"],
};

function Demo() {
  const [tab, setTab] = useState<"dash" | "rack" | "audit" | "rates">("dash");
  const [mode, setMode] = useState<Mode>("busy");
  const d = SAMPLE[mode];
  const occ = useCount(d.occ), adr = useCount(d.adr), rev = useCount(d.rev), arr = useCount(d.arr), dep = useCount(d.dep);
  const tabs = [["dash", "Dashboard", LayoutDashboard], ["rack", "Room rack", BedDouble], ["audit", "Night audit", MoonStar], ["rates", "Rates", TrendingUp]] as const;
  return (
    <div className="demo" id="demo-box">
      <div className="demo-top">
        <div className="demo-dots" aria-hidden="true"><i /><i /><i /></div>
        <div className="demo-toggle" role="group" aria-label="Pick a sample day">
          <button aria-pressed={mode === "busy"} onClick={() => setMode("busy")}>Busy Saturday</button>
          <button aria-pressed={mode === "slow"} onClick={() => setMode("slow")}>Slow Monday</button>
        </div>
        <span className="demo-sample">Sample data</span>
      </div>
      <div className="demo-tabs" role="tablist" aria-label="Demo screens">
        {tabs.map(([id, label, Ico]) => (
          <button key={id} role="tab" id={`demo-tab-${id}`} aria-selected={tab === id} aria-controls="demo-panel" onClick={() => setTab(id)}><Ico size={15} aria-hidden="true" />{label}</button>
        ))}
      </div>
      <div className="demo-body" role="tabpanel" id="demo-panel" aria-labelledby={`demo-tab-${tab}`} aria-live="polite">
        {tab === "dash" && <>
          <div className="kpis">
            <div className="kpi"><span>Occupancy</span><b>{Math.round(occ)}%</b><small>tonight</small></div>
            <div className="kpi"><span>Average rate</span><b>{money(adr)}</b><small>per room</small></div>
            <div className="kpi"><span>Room revenue</span><b>{money(rev)}</b><small>tonight</small></div>
            <div className="kpi"><span>Arrivals / departures</span><b>{Math.round(arr)} / {Math.round(dep)}</b><small>{d.inhouse} in house</small></div>
          </div>
          <div className="bars" aria-label={`Occupancy this week: ${d.week.map((v, i) => `${DAYS[i]} ${v}%`).join(", ")}`}>
            {d.week.map((v, i) => <div key={i} style={{ height: `${v}%` }} />)}
          </div>
          <div className="bars-legend" aria-hidden="true">{DAYS.map((x) => <span key={x}>{x}</span>)}</div>
        </>}
        {tab === "rack" && <>
          <div className="rack">
            {ROOMS.map((r) => { const [label, color] = STATUS[r[mode]]!; return <div className="room" key={r.n}><b>{r.n}</b>{r.t}<br /><span className={`pill ${color}`}>{label}</span></div>; })}
          </div>
          <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "12px 0 0" }}>Colours always come with a written status, so nobody has to tell them apart by colour alone.</p>
        </>}
        {tab === "audit" && <ul className="checklist">
          <li><Check size={16} aria-hidden="true" /> Arrivals checked in or marked no-show<span className={`pill ${mode === "busy" ? "amber" : "green"}`}>{mode === "busy" ? "2 to review" : "Done"}</span></li>
          <li><Check size={16} aria-hidden="true" /> Room and tax posted once per night<span className="pill green">{d.inhouse} rooms</span></li>
          <li><Check size={16} aria-hidden="true" /> Cash drawers closed<span className="pill green">Done</span></li>
          <li><Check size={16} aria-hidden="true" /> Card batch balanced<span className="pill green">{money(d.rev * 0.82)}</span></li>
          <li><Check size={16} aria-hidden="true" /> Managers Report and Department Audit saved<span className="pill blue">PDF + CSV</span></li>
        </ul>}
        {tab === "rates" && <table className="mini-table">
          <caption className="sr-only">Sample nightly rates</caption>
          <thead><tr><th scope="col">Room type</th><th scope="col">Your rate</th><th scope="col">Nearby average</th><th scope="col">Status</th></tr></thead>
          <tbody>
            {[["King", 119, 124], ["Queen 2", 129, 131], ["Suite", 169, 182]].map(([t, r, m]) => {
              const rate = Number(r) + (mode === "busy" ? 20 : -15), near = Number(m) + (mode === "busy" ? 28 : -12);
              return <tr key={String(t)}><td>{t}</td><td>{money(rate)}</td><td>{money(near)}</td><td><span className={`pill ${mode === "busy" ? "red" : "green"}`}>{mode === "busy" ? "Below market" : "Open"}</span></td></tr>;
            })}
          </tbody>
        </table>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Page sections

type Status = "Live" | "Test mode" | "In certification";
const FEATURES: { ico: typeof Check; title: string; text: string; status: Status }[] = [
  { ico: LayoutDashboard, title: "Front desk on one screen", text: "Arrivals, departures and in-house guests with the exact amount owed. Take payment and check out in one step.", status: "Live" },
  { ico: CalendarDays, title: "Reservations & room rack", text: "Book, walk in, assign, move, extend, cancel or no-show. Rooms are locked while you sell them, so two clerks can't sell the last one.", status: "Live" },
  { ico: TrendingUp, title: "Rates & restrictions", text: "Nightly, weekly and monthly rates are picked automatically by length of stay. Set a minimum stay, closed to arrival, or stop sell on a calendar.", status: "Live" },
  { ico: CreditCard, title: "Folios & payments", text: "Folio entries can't be deleted or changed: mistakes are fixed with a reversal. Cash drawers, deposits and refunds are built in. Card payments go through Shift4.", status: "In certification" },
  { ico: MoonStar, title: "Automatic night audit", text: "Closes the day at your audit time, posts room and tax once, and saves the Managers Report and Department Audit.", status: "Live" },
  { ico: Sparkles, title: "Housekeeping & maintenance", text: "A cleaning board, work orders, and out-of-order dates that take rooms off sale automatically.", status: "Live" },
  { ico: RefreshCcw, title: "Channel manager", text: "Send rates and availability through SHR Windsurfer to Expedia, Booking.com and your other channels.", status: "In certification" },
  { ico: Globe, title: "Your own booking page", text: "A public page for your hotel with online booking. Shift4 shows the card boxes itself, so card numbers never pass through OnePMS.", status: "Test mode" },
  { ico: FileSignature, title: "ID scan & e-signatures", text: "Scan a driver's license barcode or send a photo link to the guest's phone. Signed registration cards are saved as PDFs.", status: "Live" },
  { ico: ChartColumn, title: "Revenue & nearby prices", text: "See what nearby hotels charge each night next to your own rates, plus revenue, tax and payment reports.", status: "Live" },
  { ico: ShieldCheck, title: "Roles, 2FA & full history", text: "An emailed code on every sign-in, an optional authenticator app, staff roles, and a tamper-evident history of every change.", status: "Live" },
  { ico: Upload, title: "Move over from your old PMS", text: "Import guests and reservations from your current PMS's CSV export, including opening balances, and run both systems side by side.", status: "Live" },
];
const STATUS_PILL: Record<Status, string> = { Live: "green", "Test mode": "amber", "In certification": "blue" };

const ROADMAP: { title: string; text: string; status: string; pill: string }[] = [
  { title: "Live Shift4 card payments", text: "The card terminal and card-on-file payments are built and run in test mode. They go live after Shift4's certification is finished.", status: "In certification", pill: "blue" },
  { title: "SHR Windsurfer CRS", text: "Reservations arrive from SHR and rates go out to your channels. Built and tested against SHR's message format; it goes live after SHR certifies it.", status: "In certification", pill: "blue" },
  { title: "Door-lock key cards", text: "The key workflow is built (check-in, room move, extension, check-out). Real encoders are added lock brand by lock brand.", status: "Next", pill: "amber" },
  { title: "Passkeys", text: "Sign in with your fingerprint, face or phone instead of a password.", status: "Planned", pill: "purple" },
  { title: "Several hotels under one owner", text: "Today each account is one hotel. Owners with more than one property will be able to switch between them.", status: "Planned", pill: "purple" },
  { title: "Guest texts & emails", text: "Pre-arrival messages, digital receipts and reminders, with an unsubscribe link on anything that isn't about the stay itself.", status: "Planned", pill: "purple" },
];

function Features() {
  return (
    <section id="features" className="alt" aria-labelledby="features-h">
      <div className="wrap">
        <div className="section-head">
          <span className="eyebrow">Features</span>
          <h2 id="features-h">Everything the front desk needs, nothing it doesn't</h2>
          <p>Built with a working hotel, for hotels. Each feature shows whether it's live today, in test mode, or waiting for a partner's certification.</p>
        </div>
        <div className="grid3">
          {FEATURES.map((f) => (
            <article className="card" key={f.title}>
              <div className="card-ico" aria-hidden="true"><f.ico size={20} /></div>
              <h3>{f.title}</h3>
              <p>{f.text}</p>
              <span className={`pill ${STATUS_PILL[f.status]}`}>{f.status}</span>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

function Why() {
  const without = [
    "Re-typing reservations from the CRS, OTAs and paper into the PMS",
    "Night audit done by hand at 3 AM, and mistakes found days later",
    "Housekeeping on paper, and rooms sold before they're clean",
    "One shared front-desk login, so nobody knows who changed what",
    "Card numbers written down or shown in full on screen",
    "No idea what the hotel next door is charging tonight",
  ];
  const withUs = [
    "Reservations, rates and availability in one place",
    "The night audit runs by itself and flags anything that needs a person",
    "A live cleaning board, and rooms can't be sold while out of order",
    "Personal logins, an emailed code on every sign-in, and a role for each person",
    "Cards are handled by Shift4; OnePMS keeps only a token and the last 4 digits",
    "Nearby hotels' prices next to your rates, every day",
  ];
  return (
    <section id="why" aria-labelledby="why-h">
      <div className="wrap">
        <div className="section-head">
          <span className="eyebrow">Why OnePMS</span>
          <h2 id="why-h">Less typing, fewer surprises</h2>
        </div>
        <div className="grid2 compare">
          <div className="card without">
            <h3><X size={20} aria-hidden="true" color="var(--danger)" /> Without OnePMS</h3>
            <ul>{without.map((t) => <li key={t}><X size={16} aria-hidden="true" /><span>{t}</span></li>)}</ul>
          </div>
          <div className="card with">
            <h3><Check size={20} aria-hidden="true" color="var(--success)" /> With OnePMS</h3>
            <ul>{withUs.map((t) => <li key={t}><Check size={16} aria-hidden="true" /><span>{t}</span></li>)}</ul>
          </div>
        </div>
      </div>
    </section>
  );
}

function Pricing() {
  const site = useSite();
  const points = [
    "Every feature included: no add-ons or tiers",
    "Pay monthly by Cash App, Venmo, Zelle or cash. Nothing is charged to a card automatically",
    "You see the exact monthly price before you create your account",
    "Stop any time by not renewing. Ask us for a copy of your data first",
    "OnePMS adds no fee on top of your card processor's fees",
  ];
  return (
    <section id="pricing" className="alt" aria-labelledby="pricing-h">
      <div className="wrap">
        <div className="section-head">
          <span className="eyebrow">Pricing</span>
          <h2 id="pricing-h">Simple and upfront</h2>
        </div>
        <div className="card price-card">
          <h3>{site.pricingHeadline}</h3>
          {site.pricingDetail && <p>{site.pricingDetail}</p>}
          <ul>{points.map((p) => <li key={p}><Check size={18} aria-hidden="true" /><span>{p}</span></li>)}</ul>
          <div className="hero-cta" style={{ justifyContent: "center", margin: 0 }}>
            <A to="/contact" className="btn primary">Ask for your price <ArrowRight size={16} aria-hidden="true" /></A>
            <A to="/refunds" className="btn">Refund & cancellation</A>
          </div>
        </div>
      </div>
    </section>
  );
}

function Faq() {
  const site = useSite();
  const qa: [string, string][] = [
    ["Is my guests' card data safe?", "OnePMS never stores full card numbers or security codes. Shift4 turns each card into a token, and OnePMS keeps only that token with the card brand and last 4 digits. Card payments are in Shift4 certification and run in test mode until it's finished."],
    ["Can I keep my current PMS while I try OnePMS?", "Yes. Import your guests and reservations from your current PMS's export and run both side by side. Switch only when you're confident."],
    ["Does it work on a tablet or phone?", "Yes. Every screen works on a phone or tablet, and you can install OnePMS like an app (Add to Home Screen) so it opens full-screen."],
    ["What if the internet goes down?", "OnePMS is online software, so it needs the internet. Print the arrivals list and a room rack from Reports as a backup. We back up the database every day."],
    ["Who owns the hotel's data?", "You do. We use it only to run OnePMS for you, never sell it, and give you a copy when you ask. See the Privacy policy."],
    ["How do I get started?", `Contact us. We'll set your price and send an access code, then you create your hotel account and set up rooms, rates and staff yourself.${site.contactEmail ? ` You can also email ${site.contactEmail}.` : ""}`],
  ];
  return (
    <section id="faq" aria-labelledby="faq-h">
      <div className="wrap">
        <div className="section-head"><span className="eyebrow">Questions</span><h2 id="faq-h">Good to know</h2></div>
        <div className="faq">{qa.map(([q, a]) => <details key={q}><summary>{q}</summary><p>{a}</p></details>)}</div>
      </div>
    </section>
  );
}

export function Landing() {
  return (
    <main id="main" tabIndex={-1}>
      <section className="hero" aria-labelledby="hero-h">
        <div className="wrap hero-grid">
          <div>
            <span className="eyebrow">Hotel property management</span>
            <h1 id="hero-h">Run your whole hotel from one screen.</h1>
            <p className="lead">Front desk, reservations, rates, housekeeping, payments, night audit and reports, all in one place. The night audit runs itself, and every sign-in is checked.</p>
            <div className="hero-cta">
              <a className="btn primary" href="/login#/signup">Register / Log in <ArrowRight size={16} aria-hidden="true" /></a>
              <A to="/#demo" className="btn"><Play size={16} aria-hidden="true" /> See it in action</A>
            </div>
            <ul className="trust">
              <li><Lock size={16} aria-hidden="true" /> Emailed code on every sign-in</li>
              <li><CreditCard size={16} aria-hidden="true" /> No card numbers stored</li>
              <li><History size={16} aria-hidden="true" /> Every change recorded</li>
            </ul>
          </div>
          <div id="demo"><Demo /></div>
        </div>
      </section>

      <section aria-label="OnePMS in numbers" style={{ paddingTop: 0 }}>
        <div className="wrap stats">
          <div className="stat"><b>100%</b><span>of sign-ins checked with an emailed code</span></div>
          <div className="stat"><b>0</b><span>card numbers or security codes stored</span></div>
          <div className="stat"><b>Every night</b><span>audit closes on its own at your audit time</span></div>
          <div className="stat"><b>Every change</b><span>saved in a history that can't be edited</span></div>
        </div>
      </section>

      <Features />
      <Why />

      <section id="roadmap" className="alt" aria-labelledby="roadmap-h">
        <div className="wrap">
          <div className="section-head">
            <span className="eyebrow">What's coming</span>
            <h2 id="roadmap-h">Where OnePMS is going</h2>
            <p>Our plans for the future. Dates depend on partners' certification, so these are goals, not promises.</p>
          </div>
          <div className="roadmap">
            {ROADMAP.map((r) => (
              <div className="road" key={r.title}>
                <div><h3>{r.title}</h3><p>{r.text}</p></div>
                <span className={`pill ${r.pill}`}>{r.status}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <Pricing />
      <Faq />

      <section className="cta" aria-labelledby="cta-h">
        <div className="wrap">
          <div className="card">
            <KeyRound size={28} aria-hidden="true" color="var(--primary)" />
            <h2 id="cta-h" style={{ marginTop: 12 }}>Ready to see your own hotel like this?</h2>
            <p>Get an access code, create your hotel account, and set up rooms and rates in an afternoon.</p>
            <div className="hero-cta">
              <A to="/contact" className="btn primary">Get an access code</A>
              <a className="btn" href="/login">Log in</a>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
